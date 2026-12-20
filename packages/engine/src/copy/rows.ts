import type pg from 'pg';

import type { Cell } from '../mask/index.ts';
import type { ResolvedLink, RowKey, RowReader, SliceTable } from '../slice/index.ts';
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
  const [only, another] = keyColumns.map((key) => columnOf(table, key).type);
  const simple = only && !another && !only.array && !only.range ? only.family : null;
  return {
    schema,
    name,
    keyKind: simple === 'integer' ? 'number' : simple === 'uuid' ? 'uuid' : 'text',
    keyWidth: keyParts(table).length,
    hasRows: problem === null,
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

const printsTheSame = (a: Column, b: Column): boolean =>
  (WHOLE_NUMBERS.has(a.typeName) && WHOLE_NUMBERS.has(b.typeName)) ||
  (a.typeName === 'uuid' && b.typeName === 'uuid');

/**
 * Reads keys, and nothing else, from inside one snapshot. Keys are always printed from the row
 * itself: `Anna@x.io` in a child can point at `anna@x.io`, and `1.0` at `1`, so a link is
 * followed by asking PostgreSQL for the parent. Only where both sides print alike is that skipped.
 */
export class SourceRows implements RowReader {
  readonly #client: SourceSession['client'];
  readonly #tables: readonly Table[];
  readonly #choice: RootChoice;
  #cursors = 0;

  /** `tables` in the order of the slice graph. */
  constructor(session: SourceSession, tables: readonly Table[], choice: RootChoice) {
    this.#client = session.client;
    this.#tables = tables;
    this.#choice = choice;
  }

  chooseRoots(index: number): AsyncIterable<RowKey[]> {
    const table = this.#table(index);
    const parts = keyParts(table).map(({ name }) => sql`c.${name}::text`);
    // A row prints its parts with commas and quotes, so ('a,b', 'c') isn't ('a', 'b,c').
    const text = parts.length === 1 ? parts[0] : sql`ROW(${joinSql(parts, COMMA)})::text`;
    const { share, seed } = this.#choice;
    return this.#stream(
      sql`SELECT ${keyOf(table, C)} FROM ${rowsOf(table, C)}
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
        found.push(...(await this.#rows(text, columnsOf([key], width))));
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
    return this.#rows(
      direct
        ? sql`SELECT DISTINCT ${printed(direct)} FROM ${this.#these(child, C)}
              WHERE ${filled(direct)}`
        : sql`SELECT DISTINCT ${keyOf(parent, P)} FROM ${this.#these(child, C)}
              JOIN ${rowsOf(parent, P)} ON ${this.#points(link)}${when}`,
      values,
    );
  }

  childrenOf(link: ResolvedLink, parents: readonly RowKey[]): AsyncIterable<RowKey[]> {
    const { child, parent } = this.#ends(link);
    const direct = this.#directKey(link);
    const values = columnsOf(parents, keyParts(parent).length);
    const when = this.#when(link, values);
    return this.#stream(
      direct
        ? sql`SELECT ${keyOf(child, C)} FROM ${passed(parent)} JOIN ${rowsOf(child, C)}
              ON ${same(direct, keyParts(parent))}`
        : sql`SELECT ${keyOf(child, C)} FROM ${this.#these(parent, P)}
              JOIN ${rowsOf(child, C)} ON ${this.#points(link)}${when}`,
      values,
    );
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
    const values = columnsOf(children, keyParts(child).length);
    const when = this.#when(link, values);
    const rows = await this.#client.query<(string | null)[]>({
      text: sql`SELECT k.n::text, ${keyOf(parent, P)} FROM ${this.#these(child, C)}
                LEFT JOIN ${rowsOf(parent, P)} ON ${this.#points(link)}
                WHERE ${filled(ownColumns(link))}${when}`,
      values,
      rowMode: 'array',
    });
    const ends = new Map<number, RowKey[]>();
    for (const [position, ...key] of rows.rows) {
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
    const { rows } = await this.#client.query<Cell[]>({
      text: sql`SELECT ${joinSql(names.length > 0 ? names : [sql`1`], COMMA)}
                FROM ${this.#these(table, C)} ORDER BY k.n`,
      values: columnsOf(keys, keyParts(table).length),
      rowMode: 'array',
      types: AS_TEXT,
    });
    if (rows.length !== keys.length) {
      throw new Error(`${table.schema}.${table.name}: some chosen rows were not found`);
    }
    return rows;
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

  async #rows(text: SqlText, values: unknown[]): Promise<RowKey[]> {
    return (await this.#client.query<string[]>({ text, values, rowMode: 'array' })).rows;
  }

  /** The answer in parts, so that a large one never has to fit in memory. */
  async *#stream(query: SqlText, values: unknown[]): AsyncIterable<RowKey[]> {
    this.#cursors += 1;
    const cursor = quoteIdent(`rows_${this.#cursors}`);
    await this.#client.query(sql`DECLARE ${cursor} NO SCROLL CURSOR FOR ${query}`, values);
    try {
      for (;;) {
        const rows = await this.#rows(sql`FETCH ${wholeNumber(FETCH)} FROM ${cursor}`, []);
        if (rows.length > 0) yield rows;
        if (rows.length < FETCH) return;
      }
    } finally {
      // After a failed query the transaction is over, and the cursor with it.
      await this.#client.query(sql`CLOSE ${cursor}`).catch(() => undefined);
    }
  }
}

/** `k`: the keys in the first parameters, one array for each part, numbered by `n`. */
function passed(table: Table): SqlText {
  const parts = keyParts(table);
  const arrays = parts.map((_, i) => sql`$${wholeNumber(i + 1)}::text[]`);
  const names = parts.map((_, i) => sql`k${wholeNumber(i)}`);
  return sql`unnest(${joinSql(arrays, COMMA)})
             WITH ORDINALITY AS k(${joinSql(names, COMMA)}, n)`;
}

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
