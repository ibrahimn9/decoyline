import pg from 'pg';

import { Original } from '../original.ts';
import { qualified, quoteIdent, sql } from '../sql/index.ts';
import type { SqlText } from '../sql/index.ts';
import type { ColumnType, Family } from '../types.ts';
import type { Column, Table } from './read.ts';
import type { SourceSession } from './source.ts';

export interface Sample {
  /** In memory only, and only until the column is judged (LLD 2 §4). */
  values: Original[];
  /** Why there are none, if something went wrong. Never PostgreSQL's own text. */
  problem: string | null;
}

const MOST_VALUES = 1_000;
const LONGEST_TEXT = 10_000;
const LONGEST_JSON = 50_000;
/** Read of a large table, for each column. The same blocks each time, so mostly from memory. */
const BYTES_TO_READ = 16 * 1024 * 1024;

/** For the others the type already says everything, so their values stay in production. */
const WORTH_READING: ReadonlySet<Family> = new Set([
  'text',
  'integer',
  'number',
  'date',
  'json',
  'network',
]);

/** Reads up to 1,000 values of one column that aren't empty (LLD 2 §4). */
export async function sampleColumn(
  { client }: SourceSession,
  table: Table,
  column: Column,
): Promise<Sample> {
  const { type } = column;
  if (column.generated || type.problem !== null || !WORTH_READING.has(type.family)) {
    return { values: [], problem: null };
  }
  const share = Math.min(100, (100 * BYTES_TO_READ) / Math.max(1, table.sizeBytes));
  const longest = type.family === 'json' ? LONGEST_JSON : LONGEST_TEXT;

  // A failed query would end the snapshot. Going back to the savepoint also restores the timeout.
  await client.query('SAVEPOINT sample');
  try {
    await client.query("SET LOCAL statement_timeout = '30s'");
    const { rows } = await client.query<{ value: string }>(query(table, column.name, type, share), [
      longest,
      MOST_VALUES,
      ...(share < 100 ? [share] : []),
    ]);
    return { values: rows.map(({ value }) => new Original(value)), problem: null };
  } catch (error) {
    const problem = describeProblem(error);
    if (problem === null) throw error;
    return { values: [], problem };
  } finally {
    // Going back keeps the savepoint. Left open, they pile up, and a snapshot can't be shared.
    await client
      .query('ROLLBACK TO SAVEPOINT sample; RELEASE SAVEPOINT sample')
      .catch(() => undefined);
  }
}

function query(table: Table, column: string, type: ColumnType, share: number): SqlText {
  const name = quoteIdent(column);
  // Rows of a table that inherits from this one belong to that table. Partitions are the opposite.
  const only = table.partitioned ? sql`` : sql`ONLY `;
  const blocks = share < 100 ? sql` TABLESAMPLE SYSTEM ($3) REPEATABLE (1)` : sql``;
  const from = sql`${only}${qualified(table.schema, table.name)}${blocks}`;
  const items = type.array
    ? sql`SELECT unnest(${name}) AS item FROM ${from}`
    : sql`SELECT ${name} AS item FROM ${from}`;
  const ends = type.range
    ? sql`SELECT e.item FROM (${items}) r, LATERAL (VALUES (lower(r.item)), (upper(r.item))) e (item)`
    : items;
  // The source may write dates its own way; the detectors read one.
  const text = type.family === 'date' ? sql`to_char(item, 'YYYY-MM-DD')` : sql`item::text`;
  return sql`SELECT value FROM (SELECT left(${text}, $1) AS value FROM (${ends}) i) v
    WHERE value <> '' LIMIT $2`;
}

/** Null: not about this column, so the whole reading fails. */
function describeProblem(error: unknown): string | null {
  if (!(error instanceof pg.DatabaseError)) return null;
  const code = error.code ?? '';
  if (code === '57014') return 'reading its values took too long';
  if (code === '55P03') return 'the table was locked by someone else';
  if (code === '42501') return 'the account may not read it, or row-level security hides rows';
  return code.startsWith('22') ? `its values can’t be read as text (${code})` : null;
}
