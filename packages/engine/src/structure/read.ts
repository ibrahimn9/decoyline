import type pg from 'pg';

import { readDefinitions } from './definitions.ts';
import type { Definition } from './definitions.ts';
import { readNotCopied } from './not-copied.ts';
import type { NotCopied } from './not-copied.ts';
import { readObjects } from './objects.ts';
import type { SchemaObjects } from './objects.ts';
import type { SourceSession } from './source.ts';
import { ALLOWED_EXTENSIONS, describeType, operatorSchema } from '../types.ts';
import type { ColumnType, TypeRow } from '../types.ts';

export interface Column {
  name: string;
  /** As PostgreSQL writes it, with its length and schema: `character varying(40)`. */
  typeName: string;
  type: ColumnType;
  /** Where the `=` of its type is: `pg_catalog`, or the schema of an extension. */
  operatorSchema: string;
  /** Schema and name of how its text is compared; null if its type has no such thing. */
  collation: [schema: string, name: string] | null;
  nullable: boolean;
  /** A unique index covers exactly this column. */
  unique: boolean;
  /** Computed by PostgreSQL from other columns, so never read or sent. */
  generated: boolean;
  /** A copy can't have this column at all, not even empty, because it can't have its type. */
  absent?: true;
}

export interface Table {
  schema: string;
  name: string;
  partitioned: boolean;
  /** Empty when there is no primary key (BR-26). */
  keyColumns: string[];
  /** The columns that must not repeat together, for each unique index, partial ones included. */
  uniqueSets: string[][];
  /** The columns that choose a partition. */
  partitionColumns: string[];
  /** The columns each usable index starts with, up to its first expression. */
  indexes: string[][];
  rowEstimate: number;
  /** Without indexes and long values stored apart. Partitions included. */
  sizeBytes: number;
  /** Some values are too long for a page of 8 kB, so PostgreSQL stores them apart. */
  longValues: boolean;
  /** Why none of its rows can be copied, if so. */
  problem: string | null;
  columns: Column[];
}

export interface TableName {
  schema: string;
  name: string;
}

export interface Link {
  child: TableName;
  parent: TableName;
  childColumns: string[];
  parentColumns: string[];
  /** The link can be emptied. */
  nullable: boolean;
  /** Either all of its columns are empty, or none. */
  matchFull: boolean;
  /**
   * The columns with the period, of the child and of the parent, for a link over a period: a child
   * row can point at several parents. They aren't in the lists above.
   */
  period: [child: string, parent: string] | null;
  /** PostgreSQL guarantees that the parent exists. */
  enforced: boolean;
  /** An index can find the child rows of a parent. */
  indexed: boolean;
}

/** A rule of a table about its own rows. */
export interface Check {
  schema: string;
  table: string;
  columns: string[];
  name: string;
  /**
   * SQL written by PostgreSQL. It can hold a value someone typed, so it stays in memory. Null if it
   * calls a function that someone wrote: that isn't run in production.
   */
  expression: string | null;
}

export interface Structure {
  version: number;
  tables: Table[];
  links: Link[];
  notCopied: NotCopied[];
  /** Their text can hold personal data: it stays in memory (ADR-017). */
  definitions: Definition[];
  /** What needs what. Holds the labels of enums, so it stays in memory too. */
  objects: SchemaObjects;
  checks: Check[];
  /** The first value of each enum, by the name of the column's type. In memory only too. */
  firstLabels: ReadonlyMap<string, string>;
  /** The enum inside the type of a column, by the name of that type: `mood[]`. */
  enums: ReadonlyMap<string, TableName>;
}

/** Kinds of index that find one value quickly. BRIN and GIN don't, for a plain column. */
const FINDS_EQUAL = `(SELECT m.amname IN ('btree', 'hash', 'gist')
     FROM pg_class x JOIN pg_am m ON m.oid = x.relam WHERE x.oid = i.indexrelid)`;

/**
 * Partitions are left out: the table they belong to stands for them (LLD 2 §2). Rights, sizes
 * and names only: this reads no row of any table.
 */
const TABLES = `
SELECT c.oid::integer AS id, n.nspname::text AS schema, c.relname::text AS name,
       c.relkind = 'p' AS partitioned,
       CASE WHEN c.relkind = 'p' THEN
         (SELECT coalesce(sum(greatest(leaf.reltuples, 0)), 0)
          FROM pg_partition_tree(c.oid) part JOIN pg_class leaf ON leaf.oid = part.relid
          WHERE part.isleaf)
       ELSE greatest(c.reltuples, 0) END::double precision AS "rowEstimate",
       (SELECT coalesce(sum(pg_relation_size(part.oid)), 0)
        FROM (SELECT c.oid WHERE c.relkind = 'r'
              UNION ALL
              SELECT relid FROM pg_partition_tree(c.oid) WHERE isleaf) part
       )::double precision AS "sizeBytes",
       EXISTS (SELECT FROM pg_class part
               WHERE (part.oid = c.oid OR part.oid IN (SELECT relid FROM pg_partition_tree(c.oid)))
                 AND part.reltoastrelid <> 0 AND pg_relation_size(part.reltoastrelid) > 0
       ) AS "longValues",
       CASE WHEN c.relpersistence = 'u' AND pg_is_in_recovery()
            THEN 'unlogged table: a replica has no rows of it' END AS problem,
       ARRAY(SELECT a.attname::text
             FROM pg_constraint k, unnest(k.conkey) WITH ORDINALITY AS key (number, position)
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = key.number
             WHERE k.conrelid = c.oid AND k.contype = 'p' ORDER BY key.position) AS "keyColumns",
       (SELECT coalesce(json_agg(columns), '[]')
        FROM (SELECT json_agg(a.attname ORDER BY a.attnum) AS columns
              FROM pg_index i JOIN pg_attribute a ON a.attrelid = c.oid
                -- What an expression reads is only in pg_depend. Columns of INCLUDE don't count.
                AND coalesce(array_position(i.indkey::smallint[], a.attnum) < i.indnkeyatts,
                  EXISTS (SELECT FROM pg_depend d
                          WHERE d.classid = 'pg_class'::regclass AND d.objid = i.indexrelid
                            AND d.refclassid = 'pg_class'::regclass AND d.refobjid = c.oid
                            AND d.refobjsubid = a.attnum))
              WHERE i.indrelid = c.oid AND i.indisunique AND a.attnum > 0
              GROUP BY i.indexrelid ORDER BY i.indexrelid) sets) AS "uniqueSets",
       ARRAY(SELECT a.attname::text
             FROM pg_partitioned_table p JOIN pg_attribute a ON a.attrelid = c.oid
             WHERE p.partrelid = c.oid AND a.attnum = ANY (p.partattrs::smallint[])
             ORDER BY a.attnum) AS "partitionColumns",
       (SELECT coalesce(json_agg(columns), '[]')
        FROM (SELECT json_agg(a.attname ORDER BY key.position) AS columns
              FROM pg_index i, unnest(i.indkey::smallint[]) WITH ORDINALITY AS key (number, position)
              JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = key.number
              WHERE i.indrelid = c.oid AND i.indisvalid AND i.indpred IS NULL
                AND ${FINDS_EQUAL} AND key.position <= i.indnkeyatts
                -- An expression is column 0, and this list counts from 0.
                AND key.position <= coalesce(array_position(i.indkey::smallint[], 0::smallint), 99)
              GROUP BY i.indexrelid ORDER BY i.indexrelid) usable) AS indexes
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
  AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  AND NOT EXISTS (SELECT FROM pg_depend d
                  WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
ORDER BY n.nspname, c.relname`;

const COLUMNS = `
SELECT a.attrelid::integer AS "tableId", a.attname::text AS name, a.atttypid::integer AS "typeId",
       format_type(a.atttypid, a.atttypmod) AS "typeName", a.atttypmod AS modifier,
       (SELECT ARRAY[n.nspname::text, o.collname::text]
        FROM pg_collation o JOIN pg_namespace n ON n.oid = o.collnamespace
        WHERE o.oid = a.attcollation) AS collation,
       NOT (a.attnotnull OR (SELECT t.typnotnull FROM pg_type t WHERE t.oid = a.atttypid)) AS nullable,
       a.attgenerated <> '' AS generated,
       EXISTS (SELECT FROM pg_index i
               WHERE i.indrelid = a.attrelid AND i.indisunique AND i.indisvalid
                 AND i.indnkeyatts = 1 AND i.indkey[0] = a.attnum AND i.indpred IS NULL) AS "unique"
FROM pg_attribute a
WHERE a.attrelid = ANY ($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attrelid, a.attnum`;

const TYPES = `
SELECT t.oid::integer AS oid, n.nspname::text AS schema, t.typname::text AS name,
       t.typtype::text AS kind, (t.typcategory = 'A' AND t.typelem <> 0) AS "array",
       CASE WHEN t.typcategory = 'A' THEN t.typelem
            WHEN t.typtype = 'd' THEN t.typbasetype
            ELSE coalesce(r.rngsubtype, 0) END::integer AS inner,
       t.typtypmod AS modifier,
       (SELECT l.enumlabel::text FROM pg_enum l WHERE l.enumtypid = t.oid
        ORDER BY l.enumsortorder LIMIT 1) AS "firstLabel",
       e.extname::text AS extension
FROM pg_type t
JOIN pg_namespace n ON n.oid = t.typnamespace
LEFT JOIN pg_range r ON t.oid IN (r.rngtypid, r.rngmultitypid)
LEFT JOIN pg_depend d
  ON d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e'
LEFT JOIN pg_extension e ON e.oid = d.refobjid`;

/**
 * A link declared on one partition counts for its whole table. A link over a period (PostgreSQL
 * 18) is compared without its last column, the period: that gives every row it could need.
 */
const LINKS = `
SELECT "childId", "parentId", "childColumns", "parentColumns", bool_and(nullable) AS nullable,
       bool_or("matchFull") AS "matchFull",
       min(period) AS period, bool_or(enforced) AS enforced, bool_and(indexed) AS indexed
FROM (SELECT
  coalesce(pg_partition_root(k.conrelid), k.conrelid)::oid::integer AS "childId",
  coalesce(pg_partition_root(k.confrelid), k.confrelid)::oid::integer AS "parentId",
  CASE WHEN x.period THEN ARRAY[
    (SELECT attname::text FROM pg_attribute
     WHERE attrelid = k.conrelid AND attnum = k.conkey[cardinality(k.conkey)]),
    (SELECT attname::text FROM pg_attribute
     WHERE attrelid = k.confrelid AND attnum = k.confkey[cardinality(k.confkey)])] END AS period,
  ARRAY(SELECT a.attname::text FROM unnest(x.child) WITH ORDINALITY AS key (number, position)
        JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = key.number
        ORDER BY key.position) AS "childColumns",
  ARRAY(SELECT a.attname::text FROM unnest(x.parent) WITH ORDINALITY AS key (number, position)
        JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = key.number
        ORDER BY key.position) AS "parentColumns",
  -- With MATCH FULL, one empty column isn't enough: all of them must be.
  (SELECT CASE WHEN k.confmatchtype = 'f' THEN bool_and(NOT a.attnotnull)
               ELSE bool_or(NOT a.attnotnull) END
   FROM pg_attribute a
   WHERE a.attrelid = k.conrelid AND a.attnum = ANY (x.child)) AS nullable,
  k.confmatchtype = 'f' AS "matchFull",
  -- A link of one partition says nothing about the rows of the others.
  k.convalidated AND coalesce((to_jsonb(k) ->> 'conenforced')::boolean, true)
    AND coalesce(pg_partition_root(k.conrelid), k.conrelid) = k.conrelid AS enforced,
  EXISTS (SELECT FROM pg_index i
          WHERE i.indrelid = k.conrelid AND i.indisvalid AND i.indpred IS NULL AND ${FINDS_EQUAL}
            AND i.indnkeyatts >= cardinality(x.child)
            AND (i.indkey::smallint[])[0:cardinality(x.child) - 1] @> x.child) AS indexed
FROM pg_constraint k
CROSS JOIN LATERAL (
  SELECT period,
         CASE WHEN period THEN trim_array(k.conkey, 1) ELSE k.conkey END AS child,
         CASE WHEN period THEN trim_array(k.confkey, 1) ELSE k.confkey END AS parent
  FROM (SELECT coalesce((to_jsonb(k) ->> 'conperiod')::boolean, false) AS period) p
) x
WHERE k.contype = 'f' AND k.conparentid = 0) link
GROUP BY 1, 2, 3, 4
ORDER BY 1, 2, 3, 4`;

const CHECKS = `
SELECT n.nspname::text AS schema, c.relname::text AS "table",
       ARRAY(SELECT a.attname::text FROM pg_attribute a
             WHERE a.attrelid = c.oid AND a.attnum = ANY (k.conkey) ORDER BY a.attnum) AS columns,
       k.conname::text AS name,
       CASE WHEN NOT EXISTS (
         SELECT FROM pg_depend d
         WHERE d.classid = 'pg_constraint'::regclass AND d.objid = k.oid
           AND d.refclassid IN ('pg_proc'::regclass, 'pg_operator'::regclass)
           AND NOT EXISTS (SELECT FROM pg_depend e
                           WHERE e.classid = d.refclassid AND e.objid = d.refobjid
                             AND e.deptype = 'e'))
       THEN pg_get_expr(k.conbin, k.conrelid) END AS expression
FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE k.contype = 'c' AND cardinality(k.conkey) > 0 AND c.oid = ANY ($1::oid[])
ORDER BY 1, 2, 4`;

interface TableRow extends Omit<Table, 'columns'> {
  id: number;
}
interface ColumnRow extends Omit<Column, 'type' | 'operatorSchema'> {
  tableId: number;
  typeId: number;
  modifier: number;
}
interface LinkRow extends Omit<Link, 'child' | 'parent'> {
  childId: number;
  parentId: number;
}

async function rows<T extends pg.QueryResultRow>(
  client: pg.Client,
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  return (await client.query<T>(text, values)).rows;
}

/** Reads tables, columns, links and definitions from the catalogs (FR-SRC-03, FR-SRC-04). */
export async function readStructure({ client, version }: SourceSession): Promise<Structure> {
  const tableRows = await rows<TableRow>(client, TABLES);
  const types = new Map((await rows<TypeRow>(client, TYPES)).map((type) => [type.oid, type]));

  const tables = new Map<number, Table>(
    tableRows.map(({ id, ...table }) => [id, { ...table, columns: [] }]),
  );
  const firstLabels = new Map<string, string>();
  const enums = new Map<string, TableName>();
  for (const { tableId, typeId, modifier, ...column } of await rows<ColumnRow>(client, COLUMNS, [
    [...tables.keys()],
  ])) {
    const type = describeType(typeId, types);
    const label = firstLabelOf(typeId, types);
    if (label !== null) firstLabels.set(column.typeName, label);
    const labels = enumIn(typeId, types);
    if (labels) enums.set(column.typeName, labels);
    tables.get(tableId)?.columns.push({
      ...column,
      type: modifier < 0 ? type : { ...type, modifier },
      operatorSchema: operatorSchema(typeId, types),
    });
  }

  const links: Link[] = [];
  for (const { childId, parentId, ...link } of await rows<LinkRow>(client, LINKS)) {
    const child = tables.get(childId);
    const parent = tables.get(parentId);
    // Both ends are missing only for tables of an extension, which are listed as not copied.
    if (!child || !parent) continue;
    links.push({
      child: { schema: child.schema, name: child.name },
      parent: { schema: parent.schema, name: parent.name },
      ...link,
    });
  }

  return {
    version,
    tables: [...tables.values()],
    links,
    notCopied: await readNotCopied(client),
    definitions: await readDefinitions(client),
    objects: await readObjects(client, ALLOWED_EXTENSIONS),
    checks: await rows<Check>(client, CHECKS, [[...tables.keys()]]),
    firstLabels,
    enums,
  };
}

/** Materialized views that have rows, with the types of their columns. */
export async function readFilledViews(
  client: pg.Client,
): Promise<(TableName & { columns: { name: string; type: ColumnType }[] })[]> {
  const types = new Map((await rows<TypeRow>(client, TYPES)).map((type) => [type.oid, type]));
  const views = await rows<TableName & { id: number }>(
    client,
    `SELECT c.oid::integer AS id, n.nspname::text AS schema, c.relname::text AS name
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'm' AND c.relispopulated ORDER BY 2, 3`,
  );
  const columns = await rows<ColumnRow>(client, COLUMNS, [views.map(({ id }) => id)]);
  return views.map(({ id, schema, name }) => ({
    schema,
    name,
    columns: columns
      .filter(({ tableId }) => tableId === id)
      .map((column) => ({ name: column.name, type: describeType(column.typeId, types) })),
  }));
}

function firstLabelOf(oid: number, types: ReadonlyMap<number, TypeRow>): string | null {
  const type = types.get(oid);
  return type?.kind === 'd' ? firstLabelOf(type.inner, types) : (type?.firstLabel ?? null);
}

function enumIn(oid: number, types: ReadonlyMap<number, TypeRow>): TableName | null {
  const type = types.get(oid);
  if (!type || type.kind === 'e') return type ? { schema: type.schema, name: type.name } : null;
  return type.inner === 0 ? null : enumIn(type.inner, types);
}
