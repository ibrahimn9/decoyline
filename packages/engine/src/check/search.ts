import type pg from 'pg';

import type { Fingerprints, Hit } from './fingerprints.ts';
import type { Findings } from './report.ts';
import { kindsInText, KIND_WORDS } from '../detect/index.ts';
import { blankOf, splitArray, writePath } from '../mask/index.ts';
import type { ColumnRule, JsonPath, MaskedColumn, PathRule } from '../mask/index.ts';
import {
  joinSql,
  literal,
  qualified,
  quoteIdent,
  sql,
  typeName,
  wholeNumber,
} from '../sql/index.ts';
import type { SqlText } from '../sql/index.ts';
import type { Family } from '../structure/index.ts';

/** What the check expects in one column of the master. */
export interface ColumnToCheck {
  name: string;
  family: Family;
  array: boolean;
  /** Null: it must be empty in every row. An expression: true where the value is the blank. */
  blank: SqlText | null | undefined;
  /**
   * Which originals can be here by chance: a fake name can be somebody else's, and a short code
   * can equal another short code.
   */
  chance: 'none' | 'names' | 'all';
  /** Somebody wrote why names may be here (BR-39). */
  allowsNames: boolean;
  /** Kept without a reason, so it may hold nothing that looks personal. */
  patterns: boolean;
  /** The reviewed paths of a JSON column. */
  paths: ReadonlyMap<string, PathRule> | null;
}

const FAKE_NAMES = new Set(['name', 'address', 'company']);
/** From here on, codes are long enough never to be equal by chance. */
const LONG_CODE = 10;

/** The check of a column that a refresh writes. */
export function checkOf(
  column: MaskedColumn,
  columnType: string,
  rule: ColumnRule | undefined,
): ColumnToCheck {
  const { name, type, treatment } = column;
  const common = { name, family: type.family, array: type.array, paths: null };
  if (
    treatment.do === 'leave_out' ||
    (treatment.do === 'mask' && treatment.mask.kind === 'blank')
  ) {
    const blank = blankCheck(column, columnType);
    return { ...common, blank, chance: 'all', allowsNames: false, patterns: false };
  }
  if (treatment.do === 'keep') {
    return {
      ...common,
      blank: undefined,
      chance: 'none',
      allowsNames: rule?.allowsNames === true,
      patterns: rule?.explained !== true,
    };
  }
  const { mask, key } = treatment;
  const isShort = mask.kind === 'identifier' && key.room < LONG_CODE;
  return {
    ...common,
    blank: undefined,
    chance: isShort ? 'all' : FAKE_NAMES.has(mask.kind) ? 'names' : 'none',
    allowsNames: false,
    patterns: mask.kind === 'json' && rule?.explained !== true,
    paths: mask.kind === 'json' ? mask.paths : null,
  };
}

/** A column that PostgreSQL computed from others: fake names can be in it, nothing else. */
export const computedCheck = (name: string, family: Family, array: boolean): ColumnToCheck => ({
  name,
  family,
  array,
  blank: undefined,
  chance: 'names',
  allowsNames: false,
  patterns: false,
  paths: null,
});

/** C3: an expression that is true where the column holds its blank; null if it must be NULL. */
function blankCheck(column: MaskedColumn, columnType: string): SqlText | null {
  const value = quoteIdent(column.name);
  if (column.nullable) return null;
  if (!column.unique) {
    const text = blankOf(column)?.(0) ?? '';
    const blank = literal(column.labels?.get(text) ?? text);
    return sql`${value}::text = (${blank}::${typeName(columnType)})::text`;
  }
  // Running numbers (BR-12). Compared as text, because the type can be almost anything.
  return column.type.family === 'uuid'
    ? sql`${value}::text ~ '^0{8}-0{4}-0{4}-0{4}-[0-9]{12}$'`
    : sql`${value}::text ~ '^[0-9]{1,15}([.]0+)?$'`;
}

/** Numbers and dates equal each other by chance, so they say nothing. */
const SILENT: ReadonlySet<Family> = new Set([
  'boolean',
  'date',
  'geometry',
  'integer',
  'number',
  'time',
]);

/** Types whose values are compared whole: no word or number of a person can be inside them. */
const WHOLE_ONLY: ReadonlySet<Family> = new Set(['uuid', 'network']);

const BATCH = { first: 32, most: 4_096, characters: 4_000_000 };
/** Different values of one column that are looked up once only. */
const REMEMBERED = 10_000;

/** Reads tables of the master and compares every text with the originals (C1, C2, C3). */
export class MasterSearch {
  readonly #client: pg.Client;
  readonly #originals: Fingerprints;
  readonly #findings: Findings;
  readonly #signal: AbortSignal | undefined;
  readonly allowed = new Map<string, number>();
  rows = 0;
  values = 0;

  constructor(
    client: pg.Client,
    originals: Fingerprints,
    findings: Findings,
    signal?: AbortSignal,
  ) {
    this.#client = client;
    this.#originals = originals;
    this.#findings = findings;
    this.#signal = signal;
  }

  /** Answers the number of rows. `only`: not the rows of tables that inherit from it. */
  async table(
    { schema, name }: { schema: string; name: string },
    only: boolean,
    columns: readonly ColumnToCheck[],
  ): Promise<number> {
    const looked = columns.filter(
      ({ family, blank }) => blank !== undefined || !SILENT.has(family),
    );
    const selected = looked.map(({ name: column, blank }) => {
      const value = quoteIdent(column);
      if (blank === undefined) return sql`${value}::text`;
      return blank === null ? sql`(${value} IS NULL)::text` : sql`(${blank})::text`;
    });
    const list = joinSql(selected.length > 0 ? selected : [sql`NULL`], sql`, `);
    const looks = looked.map((column) => this.#lookAt(`${schema}.${name}.${column.name}`, column));

    await this.#client.query(
      sql`DECLARE master_rows NO SCROLL CURSOR WITH HOLD FOR
          SELECT ${list} FROM ${only ? sql`ONLY ` : sql``}${qualified(schema, name)}`,
    );
    let count = 0;
    try {
      for (let size = BATCH.first; ;) {
        this.#signal?.throwIfAborted();
        const { rows } = await this.#client.query<(string | null)[]>({
          text: sql`FETCH ${wholeNumber(size)} FROM master_rows`,
          rowMode: 'array',
        });
        let characters = 0;
        for (const row of rows) {
          for (const [i, cell] of row.entries()) {
            if (cell === null) continue;
            characters += cell.length;
            looks[i]?.(cell);
          }
        }
        count += rows.length;
        if (rows.length < size) break;
        const fitting = Math.floor((BATCH.characters * rows.length) / (characters + 1));
        size = Math.max(1, Math.min(fitting, 4 * size, BATCH.most));
      }
    } finally {
      await this.#client.query('CLOSE master_rows').catch(() => undefined);
    }
    this.rows += count;
    return count;
  }

  /** What happens with each value of one column. */
  #lookAt(place: string, column: ColumnToCheck): (cell: string) => void {
    if (column.blank !== undefined) {
      return (cell) => {
        if (cell !== 'true') {
          this.#findings.add('not_empty', place, 'It is left out, but has a value.');
        }
      };
    }
    const look = this.#compare(place, column);
    const seen = new Set<string>();
    return (cell) => {
      this.values += 1;
      // A value that was fine once is fine again. One that wasn't is counted each time.
      if (seen.has(cell)) return;
      const isFine = look(cell);
      if (isFine && seen.size < REMEMBERED && cell.length < 100) seen.add(cell);
    };
  }

  /** Answers whether nothing was found. */
  #compare(place: string, column: ColumnToCheck): (cell: string) => boolean {
    const { family, array, chance, allowsNames, patterns, paths } = column;
    const judge = (text: string, path: JsonPath | null): boolean => {
      const rule = paths && path ? paths.get(writePath(path)) : undefined;
      const hit = this.#find(text, family);
      let fine = true;
      if (hit.other && chance !== 'all') {
        fine = false;
        this.#findings.add('original', place, 'It has an original value of a masked column.');
      }
      const byChance = chance !== 'none' || (rule?.do === 'mask' && FAKE_NAMES.has(rule.mask.kind));
      if (hit.name && !byChance) {
        fine = false;
        if (allowsNames) this.allowed.set(place, (this.allowed.get(place) ?? 0) + 1);
        else {
          this.#findings.add(
            'original',
            place,
            'It has a name or an address of a masked column. Mask it, leave it out, or allow names here with a reason.',
          );
        }
      }
      // In a masked JSON column, only the paths that are kept can hold something real.
      if (patterns && (paths === null || rule?.do === 'keep')) {
        for (const kind of kindsInText(text)) {
          fine = false;
          this.#findings.add(
            'pattern',
            place,
            `It is kept without a reason, and has something that looks like: ${KIND_WORDS[kind]}.`,
          );
        }
      }
      return fine;
    };
    const one = (text: string): boolean =>
      family === 'json' ? this.#json(text, judge) : judge(text, null);
    if (!array) return one;
    return (cell) =>
      splitArray(cell).items.reduce((fine, item) => (item === null || one(item)) && fine, true);
  }

  #find(text: string, family: Family): Hit {
    if (WHOLE_ONLY.has(family)) return this.#originals.findWhole(text);
    if (family !== 'binary' || !text.startsWith('\\x')) return this.#originals.find(text);
    return this.#originals.find(Buffer.from(text.slice(2), 'hex').toString('utf8'));
  }

  /** Every text and every key in a JSON value. */
  #json(text: string, judge: (text: string, path: JsonPath) => boolean): boolean {
    let fine = true;
    const visit = (value: unknown, path: JsonPath): void => {
      if (typeof value === 'string') fine = judge(value, path) && fine;
      else if (Array.isArray(value)) for (const item of value) visit(item, [...path, null]);
      else if (typeof value === 'object' && value !== null) {
        for (const [key, item] of Object.entries(value)) {
          // A key has no path of its own, so a name in it never counts as one of our fakes.
          fine = judge(key, []) && fine;
          visit(item, [...path, key]);
        }
      }
    };
    visit(JSON.parse(text), []);
    return fine;
  }
}
