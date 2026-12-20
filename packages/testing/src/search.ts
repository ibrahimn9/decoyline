import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { joinSql, qualified, quoteIdent, sql } from '@decoyline/engine/sql';
import type { SqlText } from '@decoyline/engine/sql';
import type pg from 'pg';

import { CANARIES } from './canaries.ts';
import type { Canary } from './canaries.ts';

export interface Finding {
  /** The canary's id, not its value. */
  canary: string;
  place: string;
}

// Text ------------------------------------------------------------------------------

interface Needle {
  canary: Canary;
  text: string;
  /** Searched in the text as it is, or in lower case. */
  lower: boolean;
  /** Counts only when no digit touches it. */
  alone: boolean;
}

/**
 * Base64 groups three bytes at a time, so a value has three spellings, depending on what comes
 * before it. Only the characters that depend on the value alone are kept.
 */
function base64Forms(value: string): string[] {
  const bytes = Buffer.from(value, 'utf8');
  return [0, 1, 2].map((before) => {
    const encoded = Buffer.concat([Buffer.alloc(before), bytes]).toString('base64');
    return encoded.slice(
      Math.ceil((before * 8) / 6),
      Math.floor(((before + bytes.length) * 8) / 6),
    );
  });
}

function needlesOf(canary: Canary): Needle[] {
  return canary.forms.flatMap((form) => {
    const lower = (text: string, alone: boolean): Needle => ({
      canary,
      text: text.toLowerCase(),
      lower: true,
      alone,
    });
    if (canary.kind === 'exact') return [lower(form, true)];
    return [
      lower(form, false),
      lower(Buffer.from(form, 'utf8').toString('hex'), false),
      ...base64Forms(form).map((text) => ({ canary, text, lower: false, alone: false })),
    ];
  });
}

const isDigit = (character: string | undefined) => character !== undefined && /\d/.test(character);

function contains(haystack: string, needle: Needle): boolean {
  for (let at = haystack.indexOf(needle.text); at >= 0; at = haystack.indexOf(needle.text, at + 1))
    if (!needle.alone || !(isDigit(haystack[at - 1]) || isDigit(haystack[at + needle.text.length])))
      return true;
  return false;
}

/** Searches for a fixed set of canaries. Building it once and reusing it is faster. */
export class CanarySearch {
  readonly #needles: Needle[];
  /** Pieces of a longer text must overlap by this much, with a neighbour on both sides. */
  readonly overlap: number;

  constructor(canaries: readonly Canary[] = CANARIES) {
    this.#needles = canaries.flatMap(needlesOf);
    this.overlap = Math.max(0, ...this.#needles.map(({ text }) => text.length)) + 2;
  }

  /** The canaries that appear in `text`. */
  inText(text: string): Canary[] {
    const lower = text.toLowerCase();
    const found = this.#needles.filter((needle) => contains(needle.lower ? lower : text, needle));
    return [...new Set(found.map(({ canary }) => canary))];
  }
}

/** Searches a log, a message, an API answer… */
export function searchText(
  text: string,
  place: string,
  search: CanarySearch = new CanarySearch(),
): Finding[] {
  return search.inText(text).map(({ id }) => ({ canary: id, place }));
}

// Files -----------------------------------------------------------------------------

/** Compressed content hides everything from a text search, so it is refused, not passed. */
const COMPRESSED: readonly (readonly [name: string, start: string])[] = [
  ['gzip', '\x1f\x8b'],
  ['zstd', '\x28\xb5\x2f\xfd'],
  ['zip', 'PK\x03\x04'],
  ['lz4', '\x04\x22\x4d\x18'],
  ['xz', '\xfd7zXZ'],
  ['bzip2', 'BZh'],
  ['pg_dump archive', 'PGDMP'],
];

export class CompressedFileError extends Error {
  override readonly name = 'CompressedFileError';
}

/** Searches a file, or every file below a folder, without loading a whole file in memory. */
export async function searchFiles(
  path: string,
  search: CanarySearch = new CanarySearch(),
): Promise<Finding[]> {
  const info = await lstat(path);
  if (info.isDirectory()) {
    const findings: Finding[] = [];
    for (const name of (await readdir(path)).sort()) {
      findings.push(...searchText(name, `name of ${join(path, name)}`, search));
      findings.push(...(await searchFiles(join(path, name), search)));
    }
    return findings;
  }
  if (!info.isFile()) return [];

  const found = new Set<string>();
  let kept = '';
  let start = true;
  // One character per byte, so binary files and cut characters do no harm. Canaries are ASCII.
  for await (const chunk of createReadStream(path, { encoding: 'latin1' })) {
    const text = String(chunk);
    if (start) {
      const format = COMPRESSED.find(([, magic]) => text.startsWith(magic));
      if (format) throw new CompressedFileError(`${path} is compressed (${format[0]}): unpack it`);
      start = false;
    }
    const piece = kept + text;
    for (const { id } of search.inText(piece)) found.add(id);
    kept = piece.slice(-search.overlap);
  }
  return [...found].map((canary) => ({ canary, place: path }));
}

// Databases -------------------------------------------------------------------------

/** Definitions PostgreSQL stores in a parsed form: they must be printed to be searched. */
const DEFINITIONS: readonly (readonly [place: string, query: string])[] = [
  ['default definitions', 'SELECT pg_get_expr(adbin, adrelid) FROM pg_attrdef'],
  ['constraint definitions', 'SELECT pg_get_constraintdef(oid) FROM pg_constraint'],
  ['index definitions', 'SELECT pg_get_indexdef(indexrelid) FROM pg_index'],
  [
    'partition definitions',
    'SELECT pg_get_expr(relpartbound, oid) FROM pg_class WHERE relpartbound IS NOT NULL',
  ],
  ['partition definitions', "SELECT pg_get_partkeydef(oid) FROM pg_class WHERE relkind = 'p'"],
  ['statistics definitions', 'SELECT pg_get_statisticsobjdef(oid) FROM pg_statistic_ext'],
  ['view definitions', "SELECT pg_get_viewdef(oid) FROM pg_class WHERE relkind IN ('v', 'm')"],
  ['rule definitions', 'SELECT pg_get_ruledef(oid) FROM pg_rewrite'],
  ['trigger definitions', 'SELECT pg_get_triggerdef(oid) FROM pg_trigger'],
  [
    'function definitions',
    "SELECT pg_get_functiondef(oid) FROM pg_proc WHERE prokind IN ('f', 'p', 'w')",
  ],
  [
    'policy definitions',
    `SELECT concat_ws(' ', pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid))
     FROM pg_policy`,
  ],
  [
    'publication definitions',
    'SELECT pg_get_expr(prqual, prrelid) FROM pg_publication_rel WHERE prqual IS NOT NULL',
  ],
];

const FETCH = sql`FETCH 500 FROM canary_rows`;

/**
 * Searches one database completely: every value of every table, sequence and stored view, the
 * system catalogs (which hold comments, statistics, passwords, large objects…) and every
 * definition. Needs a superuser: anything it can't read raises an error instead of being skipped.
 */
export async function searchDatabase(
  client: pg.Client,
  search: CanarySearch = new CanarySearch(),
): Promise<Finding[]> {
  const findings = new Map<string, Finding>();
  const look = (place: string, text: string) => {
    for (const { canary } of searchText(text, place, search)) {
      findings.set(JSON.stringify([canary, place]), { canary, place });
    }
  };

  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    // One known spelling for each type, and an error instead of silently hidden rows.
    await client.query(`
      SET LOCAL row_security = off;
      SET LOCAL bytea_output = 'hex';
      SET LOCAL datestyle = 'ISO, YMD';
      SET LOCAL intervalstyle = 'postgres';
      SET LOCAL timezone = 'UTC';
      SET LOCAL extra_float_digits = 1;
      SET LOCAL search_path = pg_catalog`);

    const { rows: relations } = await client.query<{
      schema: string;
      name: string;
      kind: string;
      columns: string[];
    }>(`
      SELECT n.nspname::text AS schema, c.relname::text AS name, c.relkind::text AS kind,
             array_agg(a.attname::text ORDER BY a.attnum) AS columns
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.relkind IN ('r', 'm', 'S') AND n.nspname !~ '^pg_(toast|temp)'
      GROUP BY n.nspname, c.relname, c.relkind
      ORDER BY 1, 2`);

    for (const { schema, name, kind, columns } of relations) {
      const table = qualified(schema, name);
      const each = (place: string, query: SqlText) =>
        readAll(client, query, 1, ([text]) => {
          look(place, text ?? '');
        });
      if (kind === 'S') {
        await each(`${schema}.${name}`, sql`SELECT last_value::text FROM ${table}`);
        continue;
      }
      // ONLY: a parent's rows don't include those of tables that inherit from it.
      if (schema === 'pg_catalog') {
        await each(name, sql`SELECT t::text FROM ONLY ${table} t`);
        continue;
      }
      const list = joinSql(
        columns.map((column) => sql`${quoteIdent(column)}::text`),
        sql`, `,
      );
      const query = sql`SELECT ${list} FROM ONLY ${table}`;
      await readAll(client, query, columns.length, (texts) => {
        texts.forEach((text, i) => {
          look(`${schema}.${name}.${columns[i] ?? '?'}`, text);
        });
      });
    }

    for (const [place, query] of DEFINITIONS) {
      const { rows } = await client.query<[string | null]>({ text: query, rowMode: 'array' });
      look(place, rows.map(([text]) => text ?? '').join('\n'));
    }
  } finally {
    await client.query('ROLLBACK');
  }
  return [...findings.values()];
}

/** Reads a query in pieces and gives, for each piece, the text of every column. */
async function readAll(
  client: pg.Client,
  query: SqlText,
  columns: number,
  use: (texts: string[]) => void,
): Promise<void> {
  await client.query(sql`DECLARE canary_rows NO SCROLL CURSOR FOR ${query}`);
  for (;;) {
    const { rows } = await client.query<(string | null)[]>({ text: FETCH, rowMode: 'array' });
    if (rows.length === 0) break;
    use(Array.from({ length: columns }, (_, i) => rows.map((row) => row[i] ?? '').join('\n')));
  }
  await client.query('CLOSE canary_rows');
}
