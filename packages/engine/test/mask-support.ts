import type pg from 'pg';

import { SourceRows } from '../src/copy/rows.ts';
import { copyTable, prepareTarget } from '../src/copy/table.ts';
import type { CopiedTable } from '../src/copy/table.ts';
import { discover } from '../src/discover.ts';
import type { Discovery } from '../src/discover.ts';
import { groupColumns, masksFor, suggestMask } from '../src/mask/index.ts';
import type { ColumnRule, MaskSettings } from '../src/mask/index.ts';
import {
  chooseSlice,
  columnId,
  DEFAULT_LIMITS,
  prepareMasks,
  prepareSlice,
} from '../src/plan/index.ts';
import type { PreparedSlice, SliceRules } from '../src/plan/index.ts';
import type { Slice } from '../src/slice/index.ts';
import { joinSql, qualified, quoteIdent, sql } from '../src/sql/index.ts';
import type { SqlText } from '../src/sql/index.ts';
import { readStructure } from '../src/structure/index.ts';
import type { SourceSession, Structure } from '../src/structure/index.ts';

export const MASK_KEY = Buffer.alloc(32, 7);
export const FRANCE: MaskSettings = { language: 'fr', country: 'FR' };

/**
 * The strictest useful decisions: every column gets the fake that detection suggests or its type
 * allows. Only what has no fake and joins tables, such as a `smallint` key, is kept, and the
 * columns in `kept`, as `table.column`.
 */
export function maskEverything(
  { tables, links }: Pick<Discovery, 'tables' | 'links'>,
  kept: readonly string[] = ['attachments.subject_type'],
) {
  const groups = groupColumns(
    links.flatMap(({ child, parent, childColumns, parentColumns }) =>
      childColumns.map((name, i) => ({
        child: columnId(child.schema, child.name, name),
        parent: columnId(parent.schema, parent.name, parentColumns[i] ?? ''),
      })),
    ),
  );
  const types = new Map(
    tables.flatMap((table) =>
      table.columns.map((column) => [columnId(table.schema, table.name, column.name), column.type]),
    ),
  );
  const rules = new Map<string, ColumnRule>();
  for (const table of tables) {
    for (const { name, type, typeName, unique, generated, suggestion } of table.columns) {
      if (generated || type.problem !== null) continue;
      const id = columnId(table.schema, table.name, name);
      const members = groups.get(id)?.members ?? [];
      const isEmail = members.length === 0 && suggestion.kind === 'email';
      const inKey = members.length > 0 || unique || table.uniqueSets.some((s) => s.includes(name));
      const possible = masksFor(type);
      if (kept.includes(`${table.name}.${name}`)) {
        rules.set(id, { state: 'kept', maskKind: null, options: {}, forType: typeName });
        continue;
      }
      const masked = (maskKind: string, options = {}): ColumnRule => ({
        state: 'masked',
        maskKind,
        options,
        forType: typeName,
      });
      if (inKey && !isEmail) {
        const all = members.length > 0 ? members.map((m) => types.get(m)) : [type];
        const kind = (['identifier', 'date_of_birth'] as const).find((one) =>
          all.every((other) => other && masksFor(other).includes(one)),
        );
        if (kind === undefined || (kind === 'date_of_birth' && unique)) {
          rules.set(id, { state: 'kept', maskKind: null, options: {}, forType: typeName });
        } else rules.set(id, masked(kind));
        continue;
      }
      const suggested = suggestMask(suggestion.kind ?? 'opaque', name, type);
      const usual =
        possible.find((one) => one !== 'date' || table.keyColumns.length > 0) ?? 'blank';
      rules.set(
        id,
        suggested
          ? masked(suggested.kind, suggested.options)
          : masked(type.family === 'text' && possible.includes('free_text') ? 'free_text' : usual),
      );
    }
  }
  return rules;
}

export interface MaskedCopy {
  structure: Structure;
  prepared: PreparedSlice;
  slice: Slice;
  copied: CopiedTable[];
  /** Where each table went, in the order of the graph. */
  places: SqlText[];
}

export interface CopyOptions {
  rules: Omit<SliceRules, 'columns'>;
  decide?: (found: Discovery) => Map<string, ColumnRule>;
  /** The schema that receives the copy, in the database of `admin`. */
  schema: string;
  maskKey?: Buffer;
  settings?: MaskSettings;
}

/**
 * Slices, masks and writes a source into another schema, with the checks of its tables. Only for
 * throwaway test servers: the real refresh builds a database of its own (M5).
 */
export async function copyMasked(
  session: SourceSession,
  admin: pg.Client,
  { rules, decide = maskEverything, schema, maskKey = MASK_KEY, settings = FRANCE }: CopyOptions,
): Promise<MaskedCopy> {
  // Earlier copies in the same database aren't part of the source.
  const own = (place: { schema: string }) => !place.schema.startsWith('copy_');
  const withoutCopies = <T extends Pick<Structure, 'tables' | 'links'>>(all: T): T => ({
    ...all,
    tables: all.tables.filter(own),
    links: all.links.filter(({ child }) => own(child)),
  });
  const found = await discover(session, { fingerprintKey: maskKey, today: '2026-12-20' });
  const all = { ...rules, columns: decide(withoutCopies(found)) };
  const structure = withoutCopies(await readStructure(session));
  const prepared = prepareSlice(structure, all);
  if ('code' in prepared) throw new Error(prepared.message);
  const masks = prepareMasks(prepared, structure, all);
  const problems = [...prepared.problems, ...masks.problems];
  if (problems.length > 0) throw new Error(problems.map(({ message }) => message).join('\n'));
  const { slice } = await chooseSlice(session, prepared, all, maskKey, DEFAULT_LIMITS);

  await admin.query(sql`CREATE SCHEMA ${quoteIdent(schema)}`);
  await prepareTarget(admin);
  const reader = new SourceRows(session, prepared.tables, { share: rules.share, seed: 0n });
  const copied: CopiedTable[] = [];
  const places: SqlText[] = [];
  for (const [index, table] of masks.tables.entries()) {
    const origin = prepared.tables[index];
    const kept = slice.kept[index];
    if (!origin || !kept) continue;
    const into = qualified(schema, `t${index}`);
    places.push(into);
    await admin.query(
      sql`CREATE TABLE ${into} (LIKE ${qualified(origin.schema, origin.name)}
            INCLUDING CONSTRAINTS)`,
    );
    // Computed columns become plain, empty ones: their formula is a definition (M5, BR-14).
    const empty = origin.columns.filter(
      ({ name }) => table.columns.find((column) => column.name === name)?.nullable !== false,
    );
    for (const { name } of empty) {
      await admin.query(sql`ALTER TABLE ${into} ALTER COLUMN ${quoteIdent(name)} DROP NOT NULL`);
    }
    copied.push(
      await copyTable(
        reader,
        admin,
        { index, table, kept, longValues: origin.longValues, into },
        { maskKey, settings },
      ),
    );
  }
  return { structure, prepared, slice, copied, places };
}

/** Adds what must not repeat and every link PostgreSQL checks: it refuses a broken copy. */
export async function addKeys(
  admin: pg.Client,
  { prepared: { graph, tables }, places }: MaskedCopy,
): Promise<number> {
  const list = (names: readonly string[]) => joinSql(names.map(quoteIdent), sql`, `);
  const done = new Set<string>();
  const unique = async (index: number, columns: readonly string[]) => {
    const key = JSON.stringify([index, ...[...columns].sort()]);
    if (done.has(key)) return;
    done.add(key);
    await admin.query(sql`ALTER TABLE ${places[index] ?? sql``} ADD UNIQUE (${list(columns)})`);
  };
  for (const [index, table] of tables.entries()) {
    if (table.keyColumns.length > 0) await unique(index, table.keyColumns);
    for (const { name } of table.columns.filter((column) => column.unique)) {
      await unique(index, [name]);
    }
  }
  const links = graph.links.filter((link) => link.enforced && link.broken === null);
  for (const link of links) {
    await unique(link.parent, link.parentColumns);
    await admin.query(
      sql`ALTER TABLE ${places[link.child] ?? sql``} ADD FOREIGN KEY (${list(link.childColumns)})
          REFERENCES ${places[link.parent] ?? sql``} (${list(link.parentColumns)})`,
    );
  }
  return links.length;
}
