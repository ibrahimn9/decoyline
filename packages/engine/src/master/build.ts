import pg from 'pg';

import { CopiesError } from './server.ts';
import type { PreparedSlice } from '../plan/prepare.ts';
import type { TableToMask } from '../mask/index.ts';
import { qualified, quoteIdent, sql } from '../sql/index.ts';
import type { SqlText } from '../sql/index.ts';
import { nameKey } from '../structure/index.ts';
import type { LeftOut, LeftOutObject, Table } from '../structure/index.ts';

/** What the steps around the rows need to know. */
export interface MasterPlan {
  prepared: Pick<PreparedSlice, 'tables'>;
  /** In the order of the tables. */
  masks: readonly TableToMask[];
  leftOut: Pick<LeftOut, 'tables' | 'missingTables'>;
}

/** Names the place and PostgreSQL's code, never its text. */
const refusal = (what: string, error: unknown): unknown =>
  error instanceof pg.DatabaseError
    ? new CopiesError(`The copies server refused to ${what} (${error.code ?? 'unknown'}).`)
    : error;

async function run(client: pg.Client, what: string, text: SqlText): Promise<void> {
  try {
    await client.query(text);
  } catch (error) {
    throw refusal(what, error);
  }
}

const isCopied = ({ prepared, leftOut }: MasterPlan) =>
  prepared.tables.filter(({ schema, name }) => !leftOut.missingTables.has(nameKey(schema, name)));

/**
 * Lets columns be empty that can't be in the source (LLD 4 §3): those that can only be left out,
 * and computed ones, whose formula may be gone or work with empty columns now.
 */
export async function relaxEmpty(client: pg.Client, plan: MasterPlan): Promise<void> {
  const masks = new Map(plan.masks.map((mask) => [mask.label, mask]));
  const steps: [place: string, text: SqlText][] = [];
  for (const table of isCopied(plan)) {
    const mask = masks.get(`${table.schema}.${table.name}`);
    for (const { name, nullable, generated, absent } of table.columns) {
      if (nullable || absent || table.keyColumns.includes(name)) continue;
      const lifted = mask?.columns.find((column) => column.name === name)?.nullable === true;
      if (!lifted && !generated) continue;
      steps.push([
        `${table.schema}.${table.name}.${name}`,
        sql`ALTER TABLE ${qualified(table.schema, table.name)}
            ALTER COLUMN ${quoteIdent(name)} DROP NOT NULL`,
      ]);
    }
  }
  const later: typeof steps = [];
  for (const [place, text] of steps) {
    try {
      await client.query(text);
    } catch (error) {
      // From PostgreSQL 18 on, a table that inherits the rule loses it only after its parent.
      if ((error as { code?: unknown }).code !== '42P16') {
        throw refusal(`let ${place} be empty`, error);
      }
      later.push([place, text]);
    }
  }
  for (const [place, text] of later) await run(client, `let ${place} be empty`, text);
}

/** Gives computed columns their rule back where the rows allow it. Answers the ones that don't. */
export async function restoreRequired(
  client: pg.Client,
  plan: MasterPlan,
): Promise<LeftOutObject[]> {
  const without: LeftOutObject[] = [];
  for (const { schema, name: table, columns, keyColumns } of isCopied(plan)) {
    for (const { name, nullable, generated, absent } of columns) {
      if (nullable || absent || !generated || keyColumns.includes(name)) continue;
      try {
        await client.query(
          sql`ALTER TABLE ${qualified(schema, table)} ALTER COLUMN ${quoteIdent(name)} SET NOT NULL`,
        );
      } catch (error) {
        if ((error as { code?: unknown }).code !== '23502') {
          throw refusal(`check ${schema}.${table}.${name}`, error);
        }
        without.push({
          kind: 'NOT NULL of the column',
          name: `${schema}.${table}.${name}`,
          reason: 'it is computed from columns that are empty now',
        });
      }
    }
  }
  return without;
}

interface SequenceRow {
  sequence: number;
  schema: string;
  table: string;
  column: string;
  down: boolean;
}

/**
 * Sequences and the columns that take their next value from them. A partition has the same one as
 * its table, so it isn't listed.
 */
const SEQUENCES = `
SELECT s.oid::bigint::float8 AS sequence, n.nspname::text AS schema, c.relname::text AS "table",
       a.attname::text AS "column", q.seqincrement < 0 AS down
FROM (
  SELECT d.objid AS sequence, d.refobjid AS relation, d.refobjsubid AS number
  FROM pg_depend d
  WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
    AND d.deptype IN ('a', 'i') AND d.refobjsubid > 0
  UNION
  SELECT d.refobjid, f.adrelid, f.adnum
  FROM pg_depend d JOIN pg_attrdef f ON f.oid = d.objid
  WHERE d.classid = 'pg_attrdef'::regclass AND d.refclassid = 'pg_class'::regclass
) used
JOIN pg_class s ON s.oid = used.sequence AND s.relkind = 'S'
JOIN pg_sequence q ON q.seqrelid = s.oid
JOIN pg_class c ON c.oid = used.relation AND NOT c.relispartition AND c.relkind IN ('r', 'p')
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = used.number
ORDER BY s.oid, 2, 3, 4`;

/**
 * Moves each sequence after the numbers that are in use, so that a new row gets a free one.
 * Remapped numbers are in the upper half of their range (BR-32): they stay ahead of any sequence.
 */
export async function moveSequences(client: pg.Client, { prepared, masks }: MasterPlan) {
  const { rows } = await client.query<SequenceRow>(SEQUENCES);
  const last = new Map<number, { value: bigint; down: boolean }>();
  for (const { sequence, schema, table, column, down } of rows) {
    const index = prepared.tables.findIndex((one) => one.schema === schema && one.name === table);
    const origin = prepared.tables[index];
    const own = masks[index]?.columns.find(({ name }) => name === column);
    if (!origin || !own || own.type.family !== 'integer') continue;
    const { treatment } = own;
    if (treatment.do === 'mask' && treatment.mask.kind === 'identifier') continue;
    const furthest = sql`${down ? sql`min` : sql`max`}(${quoteIdent(column)})::text`;
    const found = await client.query<{ value: string | null }>(
      sql`SELECT ${furthest} AS value FROM ${onlyRowsOf(origin)}`,
    );
    const text = found.rows[0]?.value ?? null;
    if (text === null) continue;
    const value = BigInt(text);
    const before = last.get(sequence);
    if (before && (down ? before.value <= value : before.value >= value)) continue;
    last.set(sequence, { value, down });
  }
  for (const [sequence, { value }] of last) {
    await client.query(
      `SELECT setval(seqrelid::regclass, $2::bigint) FROM pg_sequence
       WHERE seqrelid = $1::bigint::oid AND $2::bigint BETWEEN seqmin AND seqmax`,
      [sequence, String(value)],
    );
  }
}

/** Without the tables that inherit from this one, which are tables of their own. */
const onlyRowsOf = ({ schema, name, partitioned }: Table): SqlText =>
  sql`${partitioned ? sql`` : sql`ONLY `}${qualified(schema, name)}`;

/**
 * Fills the materialized views, in the order they were made: one can read another. A view that
 * can't be filled stays empty and is in the report: it calls something a copy doesn't have.
 */
export async function fillViews(client: pg.Client): Promise<LeftOutObject[]> {
  const { rows } = await client.query<{ schema: string; name: string }>(
    `SELECT n.nspname::text AS schema, c.relname::text AS name
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'm' AND c.oid >= 16384 ORDER BY c.oid`,
  );
  const empty: LeftOutObject[] = [];
  for (const { schema, name } of rows) {
    try {
      await client.query(sql`REFRESH MATERIALIZED VIEW ${qualified(schema, name)}`);
    } catch (error) {
      // Classes 08, 57 and 58: the server itself is in trouble.
      const code = error instanceof pg.DatabaseError ? (error.code ?? '') : '';
      if (!/^[0-9A-Z]{5}$/.test(code) || /^(08|53|57|58|XX)/.test(code)) throw error;
      empty.push({
        kind: 'rows of the materialized view',
        name: `${schema}.${name}`,
        reason: `its query failed on the copies server (${code})`,
      });
    }
  }
  return empty;
}

/** The planner's statistics come from the masked rows: the source's hold real values. */
export const analyze = (client: pg.Client): Promise<void> =>
  run(client, 'count rows', sql`ANALYZE`);
