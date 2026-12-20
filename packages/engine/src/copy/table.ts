import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type pg from 'pg';
import { from as copyFrom } from 'pg-copy-streams';

import type { SourceRows } from './rows.ts';
import { commonKeys, maskTable } from '../mask/index.ts';
import type { Cell, JsonLosses, MaskSettings, TableMask, TableToMask } from '../mask/index.ts';
import type { KeptRows } from '../slice/index.ts';
import { joinSql, quoteIdent, sql } from '../sql/index.ts';
import type { SqlText } from '../sql/index.ts';
import { VALUE_FORMATS } from '../structure/index.ts';

/**
 * Rows read, masked and written at once. Larger batches were slower to read (ADR-022). The size of
 * the last batch decides the next one, so that a batch has about this many characters. Where
 * PostgreSQL stores long values apart, a jump in size is more likely, so there are fewer rows.
 */
const BATCH = { most: 4_096, long: 256, first: 32, characters: 4_000_000 };

/** JSON values looked at to find the common keys of a column (ADR-021). */
const SAMPLE = 1_000;
const LONGEST_SAMPLE = 100_000;

/** Names the table, the column and the kind of error. Never a value, nor PostgreSQL's own text. */
export class CopyError extends Error {
  override readonly name = 'CopyError';
}

/** Makes a connection to the copies server read values the way the source prints them. */
export async function prepareTarget(target: pg.Client): Promise<void> {
  await target.query('SET search_path = pg_catalog');
  await target.query(VALUE_FORMATS);
}

export interface TableToCopy {
  /** Position of the table in the slice graph. */
  index: number;
  table: TableToMask;
  kept: Pick<KeptRows, 'size' | 'slice'>;
  /** From the structure: a row can be much larger than a page. */
  longValues: boolean;
  /** Where the rows go. */
  into: SqlText;
}

export interface CopiedTable {
  /** Read, masked and accepted by the copies server. */
  rows: number;
  losses: ReadonlyMap<string, JsonLosses>;
}

/**
 * Copies the chosen rows of one table (LLD 4 §6). An original value exists only in this process,
 * between the two connections. Any problem stops the whole table; nothing is written unmasked.
 */
export async function copyTable(
  source: SourceRows,
  target: pg.Client,
  { index, table, kept, longValues, into }: TableToCopy,
  { maskKey, settings }: { maskKey: Buffer; settings: MaskSettings },
): Promise<CopiedTable> {
  const mask = maskTable(
    table,
    maskKey,
    settings,
    await findCommonKeys(source, index, table, kept),
  );
  if (mask.write.length === 0) {
    await refusedSafely(table, () =>
      target.query(sql`INSERT INTO ${into} SELECT FROM generate_series(1, $1::integer)`, [
        kept.size,
      ]),
    );
    return { rows: kept.size, losses: mask.losses };
  }
  const columns = joinSql(mask.write.map(quoteIdent), sql`, `);
  const writer = copyFrom(sql`COPY ${into} (${columns}) FROM STDIN`);
  await refusedSafely(table, () =>
    pipeline(
      Readable.from(maskedRows(source, index, kept, mask, longValues)),
      target.query(writer),
    ),
  );
  if (writer.rowCount !== kept.size) {
    throw new CopyError(`${table.label}: the copies server has another number of rows`);
  }
  return { rows: writer.rowCount, losses: mask.losses };
}

/** Read only when the writer is ready for more, so memory stays flat. */
async function* maskedRows(
  source: SourceRows,
  index: number,
  kept: TableToCopy['kept'],
  mask: TableMask,
  longValues: boolean,
): AsyncGenerator<string> {
  const most = longValues ? BATCH.long : BATCH.most;
  let size = BATCH.first;
  for (let from = 0; from < kept.size;) {
    const rows = await source.readRows(index, kept.slice(from, from + size), mask.read);
    from += rows.length;
    const text = mask.apply(rows).map(writeRow).join('');
    const fitting = Math.floor((BATCH.characters * rows.length) / text.length);
    size = Math.max(1, Math.min(fitting, 4 * size, most));
    yield text;
  }
}

const SPECIAL = /[\\\n\r\t]/g;
const ESCAPES: Readonly<Record<string, string>> = {
  '\\': '\\\\',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
};

/** One line of COPY's text format, which is the same in every version. */
export const writeRow = (row: readonly Cell[]): string =>
  `${row
    .map((cell) => (cell === null ? '\\N' : cell.replace(SPECIAL, (found) => ESCAPES[found] ?? '')))
    .join('\t')}\n`;

async function findCommonKeys(
  source: SourceRows,
  index: number,
  { columns }: TableToMask,
  kept: TableToCopy['kept'],
): Promise<Map<string, ReadonlySet<string>>> {
  const found = new Map<string, ReadonlySet<string>>();
  const step = Math.max(1, Math.floor(kept.size / SAMPLE));
  for (const { name, treatment } of columns) {
    if (treatment.do !== 'mask' || treatment.mask.kind !== 'json' || kept.size === 0) continue;
    const keys = Array.from({ length: Math.min(SAMPLE, kept.size) }, (_, i) =>
      kept.slice(i * step, i * step + 1),
    ).flat();
    found.set(name, commonKeys(await source.sampleRows(index, keys, name, LONGEST_SAMPLE)));
  }
  return found;
}

/** PostgreSQL quotes the value it refuses, so only its code and the names of things go on. */
async function refusedSafely(table: TableToMask, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    const { code, where, constraint } = error as Record<'code' | 'where' | 'constraint', unknown>;
    if (typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code)) throw error;
    const at = typeof where === 'string' ? /, column (.+?)(?:: |$)/.exec(where)?.[1] : undefined;
    const column = table.columns.find(({ name }) => name === at)?.name;
    const place = column === undefined ? table.label : `${table.label}.${column}`;
    const rule = typeof constraint === 'string' ? `${code}, ${constraint}` : code;
    throw new CopyError(`${place}: the copies server refused a row (${rule})`);
  }
}
