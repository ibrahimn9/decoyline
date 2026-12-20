import { startPostgres, testedMajors, urlFor, withClient } from '@decoyline/testing';
import type { TestPostgres } from '@decoyline/testing';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildCopy, keepAll, keysOf } from './slice-support.ts';
import { addressOf } from './support.ts';
import { SourceRows } from '../src/copy/rows.ts';
import { prepareSlice } from '../src/plan/index.ts';
import type { LinkRule, PreparedSlice, SliceRules } from '../src/plan/index.ts';
import { chooseRows } from '../src/slice/index.ts';
import type { LinkMode, Slice } from '../src/slice/index.ts';
import { joinSql, literal, qualified, quoteIdent, sql } from '../src/sql/index.ts';
import type { SqlText } from '../src/sql/index.ts';
import { readStructure, withSource } from '../src/structure/index.ts';
import type { Structure } from '../src/structure/index.ts';

type KeyShape =
  'integer' | 'bigint' | 'uuid' | 'text' | 'numeric' | 'pair' | 'twoNumbers' | 'unique' | 'none';

interface TableDraft {
  key: KeyShape;
  partitioned: boolean;
  rows: number;
}
interface LinkDraft {
  child: number;
  parent: number;
  nullable: boolean;
  indexed: boolean;
  undecided: boolean;
  mode: LinkMode | null;
  picks: number[];
}
interface Draft {
  tables: TableDraft[];
  links: LinkDraft[];
}

const COMMA = sql`, `;
const list = (parts: SqlText[]) => joinSql(parts, COMMA);

/** The key columns of each shape, and the value of a row in each. `n` is a column of every table. */
const KEYS: Record<KeyShape, { type: SqlText; value: (row: number) => string }[]> = {
  integer: [{ type: sql`integer`, value: (row) => String(row - 5) }],
  // Beyond 2^53, where a JavaScript number would join neighbours.
  bigint: [{ type: sql`bigint`, value: (row) => String(9_007_199_254_740_990n + BigInt(row)) }],
  uuid: [
    {
      type: sql`uuid`,
      value: (row) => `00000000-0000-4000-8000-${String(row).padStart(12, '0')}`,
    },
  ],
  text: [{ type: sql`text COLLATE "C"`, value: (row) => `k,"\\ ${row}é` }],
  numeric: [{ type: sql`numeric`, value: (row) => `${row}.${'0'.repeat(row % 3)}5` }],
  pair: [
    { type: sql`smallint`, value: (row) => String(row % 3) },
    { type: sql`text`, value: (row) => (row % 2 === 0 ? `a,${row}` : `"a"${row}`) },
  ],
  twoNumbers: [
    { type: sql`integer`, value: (row) => String(row % 4) },
    { type: sql`bigint`, value: (row) => String(row) },
  ],
  unique: [{ type: sql`integer`, value: (row) => String(row * 10) }],
  none: [],
};

/** The same number, written in another way by the child. */
const asChild = (shape: KeyShape, value: string) => (shape === 'numeric' ? `${value}00` : value);

const draft: fc.Arbitrary<Draft> = fc
  .array(
    fc.record({
      key: fc.constantFrom<KeyShape>(...(Object.keys(KEYS) as KeyShape[])),
      partitioned: fc.boolean(),
      rows: fc.integer({ min: 1, max: 25 }),
    }),
    { minLength: 2, maxLength: 12 },
  )
  .filter(([root]) => root?.key !== 'none' && root?.key !== 'unique')
  .chain((tables) => {
    const any = fc.nat({ max: tables.length - 1 });
    const link = fc
      .record({
        child: any,
        parent: any,
        nullable: fc.boolean(),
        indexed: fc.boolean(),
        undecided: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
        mode: fc.option(fc.constantFrom<LinkMode>('follow', 'required', 'soft', 'cut'), {
          freq: 5,
        }),
        picks: fc.array(fc.nat(), { minLength: 25, maxLength: 25 }),
      })
      .filter(({ parent }) => tables[parent]?.key !== 'none');
    return fc.record({
      tables: fc.constant(
        tables.map((table) => ({
          ...table,
          // A unique column can't cover partitions without being part of how they are cut.
          partitioned: table.partitioned && table.key !== 'unique',
        })),
      ),
      links: fc.array(link, { maxLength: 18 }),
    });
  });

function createStatements({ tables, links }: Draft, schema: string): SqlText[] {
  const keyName = (i: number) => quoteIdent(`Key ${i}`);
  const linkColumns = (link: number, shape: KeyShape) => KEYS[shape].map((_, i) => `l${link}_${i}`);
  const shapeOf = (table: number) => tables[table]?.key ?? 'none';
  const before: SqlText[] = [];
  const after: SqlText[] = [];
  for (const [index, { key, partitioned, rows }] of tables.entries()) {
    const table = qualified(schema, `t${index}`);
    const own = links.flatMap((link, i) => (link.child === index ? [{ link, i }] : []));
    const columns = [
      sql`n integer NOT NULL`,
      ...KEYS[key].map(({ type }, i) => sql`${keyName(i)} ${type} NOT NULL`),
      ...own.flatMap(({ link, i }) =>
        KEYS[shapeOf(link.parent)].map(
          ({ type }, part) =>
            sql`${quoteIdent(linkColumns(i, shapeOf(link.parent))[part] ?? '')} ${type} ${
              // One empty column is enough to empty a link of two.
              link.nullable && part === 0 ? sql`` : link.nullable ? sql`NULL` : sql`NOT NULL`
            }`,
        ),
      ),
    ];
    const names = KEYS[key].map((_, i) => keyName(i));
    if (key === 'unique') columns.push(sql`UNIQUE (${list(names)})`);
    else if (key !== 'none') columns.push(sql`PRIMARY KEY (${list(names)})`);
    before.push(
      sql`CREATE TABLE ${table} (${list(columns)})
          ${partitioned ? sql`PARTITION BY HASH (${names[0] ?? sql`n`})` : sql``}`,
    );
    if (partitioned) {
      for (const part of ['0', '1', '2']) {
        before.push(
          sql`CREATE TABLE ${qualified(schema, `t${index}_${part}`)} PARTITION OF ${table}
              FOR VALUES WITH (MODULUS 3, REMAINDER ${part as SqlText})`,
        );
      }
    }
    const values = Array.from({ length: rows }, (_, row) => {
      const cells = [sql`${String(row) as SqlText}`];
      for (const { value } of KEYS[key]) cells.push(literal(value(row)));
      for (const { link } of own) {
        const pick = link.picks[row] ?? 0;
        const shape = shapeOf(link.parent);
        const empty = link.nullable && pick % 3 === 0;
        const to = Math.floor(pick / 3) % (tables[link.parent]?.rows ?? 1);
        for (const { value } of KEYS[shape]) {
          cells.push(empty ? sql`NULL` : literal(asChild(shape, value(to))));
        }
      }
      return sql`(${list(cells)})`;
    });
    before.push(sql`INSERT INTO ${table} VALUES ${list(values)}`);
    for (const { link, i } of own) {
      const shape = shapeOf(link.parent);
      // Last column first: a foreign key doesn't have to follow the order of the primary key.
      const from = list(linkColumns(i, shape).map(quoteIdent).reverse());
      const to = list(KEYS[shape].map((_, part) => keyName(part)).reverse());
      if (link.indexed) after.push(sql`CREATE INDEX ON ${table} (${from})`);
      after.push(
        sql`ALTER TABLE ${table} ADD FOREIGN KEY (${from})
            REFERENCES ${qualified(schema, `t${link.parent}`)} (${to})`,
      );
    }
  }
  return [...before, ...after];
}

/** What a reviewer decided. Links are found by their columns, which are named after them. */
function rulesOf({ links }: Draft, structure: Structure, share: number): SliceRules {
  const draftOf = (column: string | undefined) =>
    links[Number(/^l(\d+)_/.exec(column ?? '')?.[1] ?? -1)];
  return {
    root: { schema: structure.tables[0]?.schema ?? '', name: 't0' },
    share,
    alwaysInclude: [],
    objects: new Map(),
    columns: keepAll(
      structure,
      structure.tables.flatMap((table) =>
        table.columns
          .filter(({ name }) => draftOf(name)?.undecided === true && draftOf(name)?.nullable)
          .map(({ name }) => `${table.name}.${name}`),
      ),
    ),
    links: structure.links.flatMap((link): LinkRule[] => {
      const mode = draftOf(link.childColumns[0])?.mode ?? null;
      if (mode === null) return [];
      const { child, parent, childColumns, parentColumns } = link;
      return [{ child, parent, childColumns, parentColumns, onlyWhen: null, declared: true, mode }];
    }),
  };
}

const LIMITS = { rows: 1e6, keys: 1e6, wholeTable: 10 };

describe.each(testedMajors())('random databases on PostgreSQL %i', (major) => {
  let server: TestPostgres;

  beforeAll(async () => {
    server = await startPostgres({ major });
    await withClient(server.adminUrl, (admin) =>
      admin.query(`CREATE ROLE reader LOGIN PASSWORD 'x'; GRANT pg_read_all_data TO reader`),
    );
  });
  afterAll(async () => {
    await server.stop();
  });

  it('slice into copies PostgreSQL accepts, the same in any order (NFR-COR-01)', async () => {
    const reader = addressOf(urlFor(server.adminUrl, { user: 'reader', password: 'x' }));
    const seen = { soft: 0, cut: 0, emptied: 0, partial: 0, linked: 0 };
    let run = 0;

    await withClient(server.adminUrl, (admin) =>
      fc.assert(
        fc.property(draft, fc.integer({ min: 1, max: 7 }), async (one, batch) => {
          run += 1;
          const schema = `s${run}`;
          const copy = `copy${run}`;
          try {
            await admin.query(sql`CREATE SCHEMA ${quoteIdent(schema)}`);
            for (const statement of createStatements(one, schema)) await admin.query(statement);

            const { small, large, turned, prepared } = await withSource(reader, async (session) => {
              const structure = await readStructure(session);
              const choose = async (
                share: number,
                turn = false,
              ): Promise<[PreparedSlice, Slice]> => {
                const links = turn ? structure.links.toReversed() : structure.links;
                const rules = rulesOf(one, structure, share);
                const ready = prepareSlice({ ...structure, links }, rules);
                if ('code' in ready) throw new Error(ready.message);
                const rows = new SourceRows(session, ready.tables, { share, seed: 42n });
                const slice = await chooseRows(ready.graph, rows, {
                  limits: LIMITS,
                  alwaysInclude: [],
                  hashSeed: 7,
                  batch: turn ? 100 : batch,
                  fewParents: turn ? 100 : 0,
                });
                return [ready, slice];
              };
              const [ready, slice] = await choose(30);
              return {
                prepared: ready,
                small: slice,
                large: (await choose(70))[1],
                turned: (await choose(30, true))[1],
              };
            });

            const sets = (slice: Slice) =>
              one.tables.map((_, i) =>
                keysOf(slice, i)
                  .map((key) => JSON.stringify(key))
                  .sort(),
              );
            expect(sets(turned)).toEqual(sets(small));
            for (const [index, keys] of sets(small).entries()) {
              expect(sets(large)[index]).toEqual(expect.arrayContaining(keys));
            }

            // Refuses to build if a key found no row, or if a foreign key is broken.
            const emptied = await buildCopy(admin, prepared, small, copy);
            expect(small.links.map((link) => link.emptied)).toEqual(emptied);

            const rows = small.kept.reduce((sum, { size }) => sum + size, 0);
            const all = one.tables.reduce((sum, table) => sum + table.rows, 0);
            seen.partial += rows > 0 && rows < all ? 1 : 0;
            seen.emptied += emptied.reduce((sum, n) => sum + n, 0);
            seen.linked += small.links.reduce((sum, { added }) => sum + added, 0);
            for (const { mode } of prepared.graph.links) {
              if (mode === 'soft' || mode === 'cut') seen[mode] += 1;
            }
          } finally {
            await admin.query(sql`DROP SCHEMA IF EXISTS ${quoteIdent(schema)},
                                  ${quoteIdent(copy)} CASCADE`);
          }
        }),
        { numRuns: 60 },
      ),
    );
    // Otherwise the cases would be too simple to prove anything.
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(10);
  }, 180_000);
});
