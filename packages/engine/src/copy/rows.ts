import type pg from 'pg';

import type { Cell } from '../mask/index.ts';
import type { FoundRows, ResolvedLink, RowKey, RowReader, SliceTable } from '../slice/index.ts';
import { joinSql, qualified, quoteIdent, sql, typeName, wholeNumber } from '../sql/index.ts';
import type { SqlText } from '../sql/index.ts';
import type { Column, SourceSession, Table } from '../structure/index.ts';

/** Which rows of the root table are chosen (FR-SLC-01, BR-25). */
export interface RootChoice {
  /** Percent, with two decimals: 0.01 to 100. */
  share: number;
  /** A whole number of 64 bits, from the masking key. */
  seed: bigint;
}

/** Rows read at once, and the keys held for them. */
const FETCH = 10_000;

/** One value that names a row: a column of its primary key, or a part of its place. */
interface KeyPart {
  name: SqlText;
  type: SqlText;
  equals: SqlText;
}

const EQUALS = sql`OPERATOR(pg_catalog.=)`;

/**
 * A row without a primary key is named by its place: the table or partition, and the position in
 * it. That holds inside one snapshot, where rows never move, and nowhere else (ADR-020).
 */
function keyParts(table: Table): KeyPart[] {
  if (table.keyColumns.length === 0) {
    const place = { name: sql`ctid`, type: sql`tid`, equals: EQUALS };
    const partition = { name: sql`tableoid`, type: sql`oid`, equals: EQUALS };
    return table.partitioned ? [partition, place] : [place];
  }
  return table.keyColumns.map((name) => {
    const column = columnOf(table, name);
    return {
      name: quoteIdent(name),
      type: typeName(column.typeName),
      equals: equals(column),
    };
  });
}

function columnOf(table: Table, name: string): Column {
  const column = table.columns.find((one) => one.name === name);
  if (!column) throw new Error(`${table.schema}.${table.name} has no column ${name}`);
  return column;
}

const equals = ({ operatorSchema }: Column) => sql`OPERATOR(${quoteIdent(operatorSchema)}.=)`;

/** How the slicing code holds the keys of this table. */
export function asSliceTable(table: Table): SliceTable {
  const { schema, name, problem, keyColumns } = table;
  const types = keyColumns.map((key) => columnOf(table, key).type);
  const plain = types.every((type) => !type.array && !type.range);
  const [only, another] = types;
  const numbers = plain && types.length > 0 && types.every(({ family }) => family === 'integer');
  const uuid = plain && !another && only?.family === 'uuid';
  return {
    schema,
    name,
    keyKind: numbers ? 'number' : uuid ? 'uuid' : 'text',
    keyWidth: keyParts(table).length,
    hasRows: problem === null,
    rows: table.rowEstimate,
  };
}

const AND = sql` AND `;
const COMMA = sql`, `;

/** Every value as the text PostgreSQL prints. */
const AS_TEXT = { getTypeParser: () => (text: string) => text } as unknown as pg.CustomTypesConfig;

/** The rows of this table, under another name. */
export const rowsOf = (table: Table, alias: SqlText): SqlText =>
  // Tables that inherit from this one are tables of their own; partitions are part of it.
  sql`${table.partitioned ? sql`` : sql`ONLY `}${qualified(table.schema, table.name)} AS ${alias}`;

const keyOf = (table: Table, alias: SqlText) =>
  joinSql(
    keyParts(table).map(({ name }) => sql`${alias}.${name}::text`),
    COMMA,
  );

const C = sql`c`;
const P = sql`p`;

const WHOLE_NUMBERS = new Set(['smallint', 'integer', 'bigint']);

const TEXTS = new Set(['text', 'varchar']);

/**
 * Whether equal values print alike. Text does under the same collation of PostgreSQL's own, which
 * all compare byte by byte; one made with CREATE COLLATION may find `a` equal to `A`.
 */
const printsTheSame = (a: Column, b: Column): boolean =>
  (WHOLE_NUMBERS.has(a.typeName) && WHOLE_NUMBERS.has(b.typeName)) ||
  (a.typeName === 'uuid' && b.typeName === 'uuid') ||
  (TEXTS.has(a.type.base) &&
    TEXTS.has(b.type.base) &&
    !a.type.array &&
    !b.type.array &&
    !a.type.range &&
    !b.type.range &&
    a.collation?.[0] === 'pg_catalog' &&
    a.collation[0] === b.collation?.[0] &&
    a.collation[1] === b.collation[1]);

/**
 * Reads keys, and nothing else, from inside one snapshot. Keys are always printed from the row
 * itself: `Anna@x.io` in a child can point at `anna@x.io`, and `1.0` at `1`, so a link is
 * followed by asking PostgreSQL for the parent. Only where both sides print alike is that skipped.
 */
export class SourceRows implements RowReader {
  readonly #client: pg.Client;
  /** Connections that are free, and who waits for one. */
  readonly #free: pg.Client[];
  readonly #queue: ((client: pg.Client) => void)[] = [];
  readonly lanes: number;
  readonly #tables: readonly Table[];
  readonly #choice: RootChoice;
  #cursors = 0;

  /** `tables` in the order of the slice graph. `others` see the same snapshot as the session. */
  constructor(
    session: SourceSession,
    tables: readonly Table[],
    choice: RootChoice,
    others: readonly SourceSession[] = [],
  ) {
    this.#client = session.client;
    this.#free = [session, ...others].map(({ client }) => client);
    this.lanes = this.#free.length;
    this.#tables = tables;
    this.#choice = choice;
  }

  tellsParent(link: ResolvedLink): boolean {
    return this.#directKey(link) !== null;
  }

  readsWhole(link: ResolvedLink): boolean {
    return this.#directKey(link)?.length === 1;
  }

  chooseRoots(index: number, along: readonly ResolvedLink[]): AsyncIterable<FoundRows> {
    const table = this.#table(index);
    const parts = keyParts(table).map(({ name }) => sql`c.${name}::text`);
    // A row prints its parts with commas and quotes, so ('a,b', 'c') isn't ('a', 'b,c').
    const text = parts.length === 1 ? parts[0] : sql`ROW(${joinSql(parts, COMMA)})::text`;
    const { share, seed } = this.#choice;
    return this.#found(
      table,
      along,
      (columns) => sql`SELECT ${columns} FROM ${rowsOf(table, C)}
          WHERE (hashtextextended(${text ?? sql``} COLLATE "C", $1::bigint)
                 & 9223372036854775807) % 10000 < $2::integer`,
      [String(seed), Math.round(share * 100)],
    );
  }

  async wholeTable(index: number, most: number): Promise<RowKey[] | null> {
    const table = this.#table(index);
    const keys = await this.#rows(
      sql`SELECT ${keyOf(table, C)} FROM ${rowsOf(table, C)} LIMIT $1::integer`,
      [most + 1],
    );
    return keys.length > most ? null : keys;
  }

  /**
   * The rows with these keys, as a person typed them. One that isn't there, or that its type
   * refuses, is missing from the answer.
   */
  async findRows(index: number, keys: readonly RowKey[]): Promise<RowKey[]> {
    const table = this.#table(index);
    const width = keyParts(table).length;
    const text = sql`SELECT ${keyOf(table, C)} FROM ${this.#these(table, C)}`;
    const found: RowKey[] = [];
    for (const key of keys) {
      if (key.length !== width) continue;
      await this.#client.query('SAVEPOINT typed_key');
      try {
        found.push(...(await rowsFrom(this.#client, text, columnsOf([key], width))));
      } catch (error) {
        // Class 22: not a value of that type. Anything else is a real failure.
        if (!String((error as { code?: unknown }).code).startsWith('22')) throw error;
        await this.#client.query('ROLLBACK TO SAVEPOINT typed_key');
      }
      await this.#client.query('RELEASE SAVEPOINT typed_key');
    }
    return found;
  }

  async parentsOf(link: ResolvedLink, children: readonly RowKey[]): Promise<RowKey[]> {
    const { child, parent } = this.#ends(link);
    const direct = this.#directKey(link);
    const values = columnsOf(children, keyParts(child).length);
    const when = this.#when(link, values);
    const { from, where } = this.#some(child, C);
    return this.#rows(
      direct
        ? sql`SELECT DISTINCT ${printed(direct)} FROM ${from} WHERE ${where} AND ${filled(direct)}`
        : sql`SELECT DISTINCT ${keyOf(parent, P)} FROM ${from}
              JOIN ${rowsOf(parent, P)} ON ${this.#points(link)}${when} WHERE ${where}`,
      values,
    );
  }

  /**
   * The rows with the keys passed in the first parameters, in no particular order. With a key of
   * one column, PostgreSQL reads their pages in their order on the disk.
   */
  #some(table: Table, alias: SqlText): { from: SqlText; where: SqlText } {
    const parts = keyParts(table);
    const [only] = parts;
    if (parts.length !== 1 || !only) return { from: this.#these(table, alias), where: sql`true` };
    return { from: rowsOf(table, alias), where: sql`${alias}.${only.name} ${anyOf(parts)}` };
  }

  childrenOf(
    link: ResolvedLink,
    parents: readonly RowKey[],
    along: readonly ResolvedLink[],
  ): AsyncIterable<FoundRows> {
    const { child, parent } = this.#ends(link);
    const direct = this.#directKey(link);
    const values = columnsOf(parents, keyParts(parent).length);
    const when = this.#when(link, values);
    return this.#found(
      child,
      along,
      (columns) =>
        direct?.length === 1 && direct[0]
          ? // PostgreSQL reads the pages of all of them in their order on the disk, once each.
            sql`SELECT ${columns} FROM ${rowsOf(child, C)}
                WHERE ${direct[0]} ${anyOf(keyParts(parent))}`
          : direct
            ? sql`SELECT ${columns} FROM ${passed(parent)} JOIN ${rowsOf(child, C)}
                ON ${same(direct, keyParts(parent))}`
            : sql`SELECT ${columns} FROM ${this.#these(parent, P)}
                JOIN ${rowsOf(child, C)} ON ${this.#points(link)}${when}`,
      values,
    );
  }

  /** Rows of `c`, each with its key and the parents it tells. */
  async *#found(
    table: Table,
    along: readonly ResolvedLink[],
    query: (columns: SqlText) => SqlText,
    values: unknown[],
  ): AsyncIterable<FoundRows> {
    const links = along.map((link) => this.#directKey(link) ?? []);
    const columns = joinSql([keyOf(table, C), ...links.map(printed)], COMMA);
    const width = keyParts(table).length;
    for await (const rows of this.#stream(query(columns), values)) {
      if (links.length === 0) {
        yield { keys: rows, parents: [] };
        continue;
      }
      let from = width;
      const parents = links.map(({ length }) => {
        const [start, end] = [from, from + length];
        from = end;
        // Rows often follow others that point at the same parent.
        const seen = new Set<string>();
        const found: RowKey[] = [];
        for (const row of rows) {
          // One empty column, and the row points nowhere.
          if (length === 1) {
            const value = row[start] as string | null;
            if (value !== null && !seen.has(value)) {
              found.push([value]);
              seen.add(value);
            }
            continue;
          }
          const key = row.slice(start, end);
          if ((key as (string | null)[]).includes(null)) continue;
          const text = JSON.stringify(key);
          if (!seen.has(text)) {
            found.push(key);
            seen.add(text);
          }
        }
        return found;
      });
      yield { keys: rows.map((row) => row.slice(0, width)), parents };
    }
  }

  async *allPairs(link: ResolvedLink): AsyncIterable<[RowKey, RowKey][]> {
    const { child, parent } = this.#ends(link);
    const direct = this.#directKey(link);
    const values: unknown[] = [];
    const when = this.#when(link, values);
    const width = keyParts(child).length;
    const pairs = this.#stream(
      direct
        ? sql`SELECT ${keyOf(child, C)}, ${printed(direct)} FROM ${rowsOf(child, C)}
              WHERE ${filled(direct)}`
        : sql`SELECT ${keyOf(child, C)}, ${keyOf(parent, P)} FROM ${rowsOf(child, C)}
              JOIN ${rowsOf(parent, P)} ON ${this.#points(link)}${when}`,
      values,
    );
    for await (const rows of pairs) {
      yield rows.map((row): [RowKey, RowKey] => [row.slice(0, width), row.slice(width)]);
    }
  }

  async filled(link: ResolvedLink, children: readonly RowKey[]): Promise<number[]> {
    const { child } = this.#ends(link);
    const values = columnsOf(children, keyParts(child).length);
    const when = this.#when(link, values);
    const rows = await this.#rows(
      sql`SELECT k.n::text FROM ${this.#these(child, C)} WHERE ${filled(ownColumns(link))}${when}`,
      values,
    );
    return rows.map(([position]) => Number(position) - 1);
  }

  async linkEnds(link: ResolvedLink, children: readonly RowKey[]): Promise<Map<number, RowKey[]>> {
    const { child, parent } = this.#ends(link);
    const direct = this.#directKey(link);
    const values = columnsOf(children, keyParts(child).length);
    const when = this.#when(link, values);
    const rows: (string | null)[][] = await this.#rows(
      direct
        ? sql`SELECT k.n::text, ${printed(direct)} FROM ${this.#these(child, C)}
              WHERE ${filled(direct)}`
        : sql`SELECT k.n::text, ${keyOf(parent, P)} FROM ${this.#these(child, C)}
              LEFT JOIN ${rowsOf(parent, P)} ON ${this.#points(link)}
              WHERE ${filled(ownColumns(link))}${when}`,
      values,
    );
    const ends = new Map<number, RowKey[]>();
    for (const [position, ...key] of rows) {
      const child = Number(position) - 1;
      const found = ends.get(child) ?? [];
      if (key.every((part) => part !== null)) found.push(key);
      ends.set(child, found);
    }
    return ends;
  }

  /**
   * The rows with these keys, in the same order, with the text of each column. A row that is
   * missing would be a fault of ours or of the source, so it stops the work (NFR-COR-03).
   */
  async readRows(
    index: number,
    keys: readonly RowKey[],
    columns: readonly string[],
  ): Promise<Cell[][]> {
    const table = this.#table(index);
    const names = columns.map((name) => sql`c.${quoteIdent(name)}`);
    const list = joinSql(names.length > 0 ? names : [sql`1`], COMMA);
    const values = columnsOf(keys, keyParts(table).length);
    const missing = () =>
      new Error(`${table.schema}.${table.name}: some chosen rows were not found`);
    if (keyParts(table).length > 1) {
      const { rows } = await this.#client.query<Cell[]>({
        text: sql`SELECT ${list} FROM ${this.#these(table, C)} ORDER BY k.n`,
        values,
        rowMode: 'array',
        types: AS_TEXT,
      });
      if (rows.length !== keys.length) throw missing();
      return rows;
    }
    // In the order of the disk, which is cheaper to read, and then in the order of the keys.
    const { from, where } = this.#some(table, C);
    const { rows } = await this.#client.query<Cell[]>({
      text: sql`SELECT ${keyOf(table, C)}, ${list} FROM ${from} WHERE ${where}`,
      values,
      rowMode: 'array',
      types: AS_TEXT,
    });
    if (rows.length !== keys.length) throw missing();
    const places = new Map(keys.map(([key], i) => [key, i]));
    const ordered: Cell[][] = Array.from({ length: keys.length });
    for (const [key, ...cells] of rows) {
      const place = places.get(key ?? '');
      if (place === undefined) throw missing();
      places.delete(key ?? '');
      ordered[place] = cells;
    }
    return ordered;
  }

  /** Values of one column in these rows, cut after `longest` characters; from arrays, each item. */
  async sampleRows(
    index: number,
    keys: readonly RowKey[],
    column: string,
    longest: number,
  ): Promise<string[]> {
    const table = this.#table(index);
    const name = sql`c.${quoteIdent(column)}`;
    const value = columnOf(table, column).type.array ? sql`unnest(${name})` : name;
    const rows = await this.#rows(
      sql`SELECT left(item::text, ${wholeNumber(longest)})
          FROM (SELECT ${value} AS item, k.n FROM ${this.#these(table, C)} ORDER BY k.n) i
          WHERE item IS NOT NULL`,
      columnsOf(keys, keyParts(table).length),
    );
    return rows.map(([text]) => text ?? '');
  }

  /** Whether a whole number in this column, or in a list of it, is below 0 or above `most`. */
  async isOutside(index: number, column: string, most: number): Promise<boolean> {
    const table = this.#table(index);
    const name = sql`c.${quoteIdent(column)}`;
    const items = columnOf(table, column).type.array
      ? sql`SELECT unnest(${name}) AS item FROM ${rowsOf(table, C)}`
      : sql`SELECT ${name} AS item FROM ${rowsOf(table, C)}`;
    const [row] = await this.#rows(
      sql`SELECT (min(item) < 0 OR max(item) > $1::bigint)::text FROM (${items}) i`,
      [most],
    );
    return row?.[0] === 'true';
  }

  #table(index: number): Table {
    const table = this.#tables[index];
    if (!table) throw new Error('a table is not in the slice graph');
    return table;
  }

  #ends(link: ResolvedLink): { child: Table; parent: Table } {
    return { child: this.#table(link.child), parent: this.#table(link.parent) };
  }

  /** The rows with the keys passed in the first parameters. */
  #these(table: Table, alias: SqlText): SqlText {
    const parts = keyParts(table);
    const columns = parts.map(({ name }) => sql`${alias}.${name}`);
    return sql`${passed(table)} JOIN ${rowsOf(table, alias)} ON ${same(columns, parts)}`;
  }

  /** `c` points at `p`. */
  #points(link: ResolvedLink): SqlText {
    const { child, parent } = this.#ends(link);
    return joinSql(
      link.childColumns.map((name, i) => {
        const to = columnOf(parent, link.parentColumns[i] ?? '');
        const own = columnOf(child, name).collation;
        // Two collations can't be compared without naming one. A foreign key uses its parent's.
        const differs = own && to.collation && String(own) !== String(to.collation);
        const how = differs && to.collation ? sql` COLLATE ${qualified(...to.collation)}` : sql``;
        return sql`c.${quoteIdent(name)} ${equals(to)} (p.${quoteIdent(to.name)}${how})`;
      }),
      AND,
    );
  }

  /**
   * The columns of `c` that hold the parent's key, in the key's order, if they are exactly that:
   * the parent surely exists, and both sides print alike.
   */
  #directKey(link: ResolvedLink): SqlText[] | null {
    const { child, parent } = this.#ends(link);
    if (!link.enforced || link.onlyWhen !== null || parent.keyColumns.length === 0) return null;
    if (parent.keyColumns.length !== link.parentColumns.length) return null;
    const columns: SqlText[] = [];
    for (const name of parent.keyColumns) {
      const own = link.childColumns[link.parentColumns.indexOf(name)];
      if (own === undefined) return null;
      if (!printsTheSame(columnOf(child, own), columnOf(parent, name))) return null;
      columns.push(sql`c.${quoteIdent(own)}`);
    }
    return columns;
  }

  /** The condition of a conditional link. Adds its value to the parameters. */
  #when({ onlyWhen }: ResolvedLink, values: unknown[]): SqlText {
    if (!onlyWhen) return sql``;
    const parameter = wholeNumber(values.push(onlyWhen.equals));
    return sql` AND c.${quoteIdent(onlyWhen.column)}::text = $${parameter}::text`;
  }

  async #rows(text: SqlText, values: unknown[]): Promise<string[][]> {
    const client = await this.#take();
    try {
      return await rowsFrom(client, text, values);
    } finally {
      this.#give(client);
    }
  }

  #take(): Promise<pg.Client> {
    const client = this.#free.shift();
    if (client) return Promise.resolve(client);
    return new Promise((resolve) => {
      this.#queue.push(resolve);
    });
  }

  #give(client: pg.Client): void {
    const next = this.#queue.shift();
    if (next) next(client);
    else this.#free.push(client);
  }

  /** The answer in parts, so that a large one never has to fit in memory. */
  async *#stream(query: SqlText, values: unknown[]): AsyncIterable<string[][]> {
    this.#cursors += 1;
    const cursor = quoteIdent(`rows_${this.#cursors}`);
    const client = await this.#take();
    try {
      await client.query(sql`DECLARE ${cursor} NO SCROLL CURSOR FOR ${query}`, values);
      try {
        for (;;) {
          const rows = await rowsFrom(client, sql`FETCH ${wholeNumber(FETCH)} FROM ${cursor}`, []);
          if (rows.length > 0) yield rows;
          if (rows.length < FETCH) return;
        }
      } finally {
        // After a failed query the transaction is over, and the cursor with it.
        await client.query(sql`CLOSE ${cursor}`).catch(() => undefined);
      }
    } finally {
      this.#give(client);
    }
  }
}

const rowsFrom = async (client: pg.Client, text: SqlText, values: unknown[]): Promise<string[][]> =>
  (await client.query<string[]>({ text, values, rowMode: 'array' })).rows;

/** `k`: the keys in the first parameters, one array for each part, numbered by `n`. */
function passed(table: Table): SqlText {
  const parts = keyParts(table);
  const arrays = parts.map((_, i) => sql`$${wholeNumber(i + 1)}::text[]`);
  const names = parts.map((_, i) => sql`k${wholeNumber(i)}`);
  return sql`unnest(${joinSql(arrays, COMMA)})
             WITH ORDINALITY AS k(${joinSql(names, COMMA)}, n)`;
}

/** `= ANY` the keys in the first parameter, for a key of one column. */
const anyOf = ([part]: readonly KeyPart[]) =>
  part ? sql`${part.equals} ANY ($1::text[]::${part.type}[])` : sql`IS NULL AND false`;

/** These columns hold the passed keys. */
const same = (columns: readonly SqlText[], parts: readonly KeyPart[]) =>
  joinSql(
    parts.map(
      (part, i) => sql`${columns[i] ?? sql``} ${part.equals} k.k${wholeNumber(i)}::${part.type}`,
    ),
    AND,
  );

const ownColumns = ({ childColumns }: ResolvedLink) =>
  childColumns.map((name) => sql`c.${quoteIdent(name)}`);

const printed = (columns: readonly SqlText[]) =>
  joinSql(
    columns.map((column) => sql`${column}::text`),
    COMMA,
  );

const filled = (columns: readonly SqlText[]) =>
  joinSql(
    columns.map((column) => sql`${column} IS NOT NULL`),
    AND,
  );

const columnsOf = (keys: readonly RowKey[], width: number): unknown[] =>
  Array.from({ length: width }, (_, i) => keys.map((key) => key[i]));
