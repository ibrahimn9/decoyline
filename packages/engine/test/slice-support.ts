import type pg from 'pg';

import { columnId } from '../src/plan/index.ts';
import type { PreparedSlice } from '../src/plan/index.ts';
import type { ColumnRule } from '../src/mask/index.ts';
import type { RowKey, Slice } from '../src/slice/index.ts';
import { joinSql, qualified, quoteIdent, sql, wholeNumber } from '../src/sql/index.ts';
import type { SqlText } from '../src/sql/index.ts';
import type { Structure, Table } from '../src/structure/index.ts';

/** Every column Kept, except those named `table.column`. */
export function keepAll(
  { tables }: Pick<Structure, 'tables'>,
  except: readonly string[] = [],
): Map<string, ColumnRule> {
  return new Map(
    tables.flatMap((table) =>
      table.columns
        .filter(({ name }) => !except.includes(`${table.name}.${name}`))
        .map(({ name, typeName }): [string, ColumnRule] => [
          columnId(table.schema, table.name, name),
          { state: 'kept', maskKind: null, options: {}, forType: typeName },
        ]),
    ),
  );
}

export const keysOf = (slice: Slice, table: number): RowKey[] => {
  const kept = slice.kept[table];
  return kept ? kept.slice(0, kept.size) : [];
};

const AND = sql` AND `;
const COMMA = sql`, `;

/**
 * Builds the slice in a schema of a throwaway test server, the way a refresh will: the chosen
 * rows, then NULL in soft and cut links, then every foreign key. PostgreSQL refuses a broken one.
 * Returns how many values were emptied, by link.
 */
export async function buildCopy(
  admin: pg.Client,
  { graph, tables }: PreparedSlice,
  slice: Slice,
  schema: string,
): Promise<number[]> {
  const place = (index: number) => qualified(schema, `t${index}`);
  await admin.query(sql`CREATE SCHEMA ${quoteIdent(schema)}`);
  for (const [index, table] of tables.entries()) {
    const keys = keysOf(slice, index);
    const names = keyNames(table);
    const passed = names.map((_, i) => sql`$${wholeNumber(i + 1)}::text[]`);
    const same = names.map((name, i) => sql`c.${name}::text = k.k${wholeNumber(i)}`);
    const aliases = names.map((_, i) => sql`k${wholeNumber(i)}`);
    await admin.query(
      sql`CREATE TABLE ${place(index)} AS
          SELECT * FROM ${qualified(table.schema, table.name)} LIMIT 0`,
    );
    const { rowCount } = await admin.query(
      sql`INSERT INTO ${place(index)} ${insertable(table)}
          SELECT c.* FROM ${qualified(table.schema, table.name)} c
          JOIN unnest(${joinSql(passed, COMMA)}) AS k(${joinSql(aliases, COMMA)})
            ON ${joinSql(same, AND)}`,
      names.map((_, i) => keys.map((key) => key[i])),
    );
    if (rowCount !== keys.length) {
      throw new Error(`${table.name}: ${rowCount ?? 0} rows for ${keys.length} keys`);
    }
  }

  const emptied: number[] = [];
  for (const link of graph.links) {
    if (link.mode !== 'soft' && link.mode !== 'cut') {
      emptied.push(0);
      continue;
    }
    const own = link.childColumns.map((name) => sql`c.${quoteIdent(name)}`);
    const points = own.map((column, i) => sql`${column} = p.${parentColumn(link, i)}`);
    const keeps = sql`NOT EXISTS (SELECT FROM ${place(link.parent)} p
                                  WHERE ${joinSql(points, AND)})`;
    const { rowCount } = await admin.query(
      sql`UPDATE ${place(link.child)} c
          SET ${joinSql(
            link.childColumns.map((name) => sql`${quoteIdent(name)} = NULL`),
            COMMA,
          )}
          WHERE ${joinSql(
            own.map((column) => sql`${column} IS NOT NULL`),
            AND,
          )} AND ${link.mode === 'cut' ? sql`true` : keeps}`,
    );
    emptied.push(rowCount ?? 0);
  }

  const unique = new Set<string>();
  for (const link of graph.links) {
    const columns = joinSql(link.parentColumns.map(quoteIdent), COMMA);
    const name = `${link.parent} ${columns}`;
    if (unique.has(name)) continue;
    unique.add(name);
    await admin.query(sql`ALTER TABLE ${place(link.parent)} ADD UNIQUE (${columns})`);
  }
  for (const link of graph.links.filter(({ enforced }) => enforced)) {
    await admin.query(
      sql`ALTER TABLE ${place(link.child)}
          ADD FOREIGN KEY (${joinSql(link.childColumns.map(quoteIdent), COMMA)})
          REFERENCES ${place(link.parent)} (${joinSql(link.parentColumns.map(quoteIdent), COMMA)})`,
    );
  }
  return emptied;
}

const parentColumn = (link: PreparedSlice['graph']['links'][number], i: number) =>
  quoteIdent(link.parentColumns[i] ?? '');

const keyNames = ({ keyColumns, partitioned }: Table): SqlText[] => {
  if (keyColumns.length > 0) return keyColumns.map(quoteIdent);
  return partitioned ? [sql`tableoid`, sql`ctid`] : [sql`ctid`];
};

/** CREATE TABLE AS makes plain columns, so computed ones are copied like any other. */
const insertable = ({ columns }: Table) =>
  sql`(${joinSql(
    columns.map(({ name }) => quoteIdent(name)),
    COMMA,
  )})`;
