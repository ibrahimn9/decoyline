import type pg from 'pg';

/** Something in the catalogs of a source, named the way PostgreSQL names it itself. */
export interface ObjectId {
  /** `pg_class`, `pg_proc`… */
  catalog: string;
  oid: number;
  /** The number of a column, or 0 for the whole object. */
  column: number;
}

export interface Relation {
  schema: string;
  name: string;
  /** pg_class.relkind */
  kind: string;
  /** The partitioned table it is a part of, however deep. Null if it isn't a partition. */
  root: number | null;
  /** By their number. */
  columns: Readonly<Record<number, string>>;
}

/** Everything that decides what can be created in a copy. Names only. */
export interface SchemaObjects {
  relations: ReadonlyMap<number, Relation>;
  /** Those a person made: domains, enums, ranges and composite types. */
  types: ReadonlyMap<number, { schema: string; name: string }>;
  /** Defaults and generated columns. */
  defaults: ReadonlyMap<number, { relation: number; column: string; generated: boolean }>;
  /** Checks of tables and domains. */
  checks: ReadonlyMap<number, { relation: number; type: number; name: string }>;
  /** Labels can hold a value someone typed, so they stay in memory. */
  labels: ReadonlyMap<number, readonly string[]>;
  dependencies: readonly Dependency[];
  /**
   * What no copy will have, whatever anyone decides (BR-14, BR-15). `listed`: `readNotCopied` has
   * it already, in words of its own.
   */
  unsupported: readonly (ObjectId & { reason: string; listed: boolean })[];
  /** Kind and full name, for messages. By `objectKey`. */
  names: ReadonlyMap<string, { kind: string; name: string }>;
}

/** `object` can't exist without `needs`. */
export interface Dependency {
  object: ObjectId;
  needs: ObjectId;
  /**
   * The other way round too: a table and its partitions have the same checks, or they can't be
   * joined. Only while both tables exist.
   */
  mutual: boolean;
}

export const objectKey = ({ catalog, oid, column }: ObjectId): string =>
  `${catalog} ${oid} ${column}`;

/** The first object a person made. Below it is only what PostgreSQL itself brought. */
const FIRST = 16_384;
const USER_SCHEMA = `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`;

const RELATIONS = `
SELECT c.oid::bigint::float8 AS oid, n.nspname::text AS schema, c.relname::text AS name,
       c.relkind::text AS kind,
       CASE WHEN c.relispartition THEN pg_partition_root(c.oid)::oid::bigint::float8 END AS root,
       (SELECT coalesce(json_object_agg(a.attnum, a.attname), '{}') FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm', 'c', 'S', 'i', 'I') AND ${USER_SCHEMA}`;

const TYPES = `
SELECT t.oid::bigint::float8 AS oid, n.nspname::text AS schema, t.typname::text AS name,
       (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder)
        FROM pg_enum e WHERE e.enumtypid = t.oid) AS labels
FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE (t.typtype IN ('d', 'e', 'r')
       OR EXISTS (SELECT FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c')) AND ${USER_SCHEMA}`;

const DEFAULTS = `
SELECT x.oid::bigint::float8 AS oid, x.adrelid::bigint::float8 AS relation, a.attname::text AS "column",
       a.attgenerated <> '' AS generated
FROM pg_attrdef x JOIN pg_attribute a ON a.attrelid = x.adrelid AND a.attnum = x.adnum`;

const CHECKS = `
SELECT oid::bigint::float8 AS oid, conrelid::bigint::float8 AS relation, contypid::bigint::float8 AS type,
       conname::text AS name
FROM pg_constraint WHERE contype = 'c'`;

/**
 * The first part is PostgreSQL's own list. It doesn't have what matters here too: a view is
 * nothing without its query, nor a composite type without its fields, and a table that inherits
 * takes over checks and generated columns.
 */
const DEPENDENCIES = `
SELECT d.classid::regclass::text AS catalog, d.objid::bigint::float8 AS oid, d.objsubid AS "column",
       d.refclassid::regclass::text AS "onCatalog", d.refobjid::bigint::float8 AS "onOid",
       d.refobjsubid AS "onColumn", false AS mutual
FROM pg_depend d WHERE d.objid >= ${FIRST} AND d.refobjid >= ${FIRST}
UNION ALL
SELECT 'pg_class', ev_class::bigint::float8, 0, 'pg_rewrite', oid::bigint::float8, 0, false
FROM pg_rewrite WHERE rulename = '_RETURN' AND oid >= ${FIRST}
UNION ALL
SELECT 'pg_type', reltype::bigint::float8, 0, 'pg_class', oid::bigint::float8, 0, false
FROM pg_class WHERE relkind = 'c' AND oid >= ${FIRST}
UNION ALL
SELECT 'pg_constraint', own.oid::bigint::float8, 0, 'pg_constraint', above.oid::bigint::float8, 0, true
FROM pg_inherits i
JOIN pg_constraint own ON own.conrelid = i.inhrelid AND own.contype = 'c' AND own.coninhcount > 0
JOIN pg_constraint above ON above.conrelid = i.inhparent AND above.contype = 'c'
  AND above.conname = own.conname
UNION ALL
SELECT 'pg_attrdef', own.oid::bigint::float8, 0, 'pg_attrdef', above.oid::bigint::float8, 0, true
FROM pg_inherits i
JOIN pg_attribute a ON a.attrelid = i.inhrelid AND a.attgenerated <> ''
JOIN pg_attribute b ON b.attrelid = i.inhparent AND b.attname = a.attname AND b.attgenerated <> ''
JOIN pg_attrdef own ON own.adrelid = a.attrelid AND own.adnum = a.attnum
JOIN pg_attrdef above ON above.adrelid = b.attrelid AND above.adnum = b.attnum`;

/** An allow list: a catalog or a kind that isn't named here is never in a copy. */
const UNSUPPORTED = `
WITH found AS (
  SELECT DISTINCT classid, objid FROM pg_depend WHERE objid >= ${FIRST}
  UNION SELECT DISTINCT refclassid, refobjid FROM pg_depend WHERE refobjid >= ${FIRST}
)
SELECT f.classid::regclass::text AS catalog, f.objid::bigint::float8 AS oid, 0 AS "column",
       'copies can''t have this kind of object' AS reason,
       c.relkind IS NOT DISTINCT FROM 'f' OR f.classid::regclass::text ~
         '^pg_(default_acl|event_trigger|foreign|publication|subscription|ts_config|user_mapping)' AS listed
FROM found f
LEFT JOIN pg_class c ON f.classid = 'pg_class'::regclass AND c.oid = f.objid
WHERE (f.classid::regclass::text <> ALL ($2::text[])
       OR c.relkind <> ALL ('{r,p,v,m,c,S,i,I,t}'))
  -- These are parts of an operator family, which is in the list itself.
  AND f.classid NOT IN ('pg_amop'::regclass, 'pg_amproc'::regclass)
  -- What an extension brings comes and goes with it.
  AND NOT EXISTS (SELECT FROM pg_depend e
                  WHERE e.classid = f.classid AND e.objid = f.objid AND e.deptype = 'e')
UNION ALL
SELECT 'pg_extension', oid::bigint::float8, 0, 'not on the list of extensions a copy may have', true
FROM pg_extension WHERE extname <> ALL ($1::text[])
UNION ALL
SELECT 'pg_proc', p.oid::bigint::float8, 0, x.reason, x.reason LIKE 'written%'
FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang JOIN pg_namespace n ON n.oid = p.pronamespace,
LATERAL (SELECT CASE
  WHEN NOT l.lanpltrusted AND NOT (l.lanname = 'internal' AND p.prokind = 'a')
    THEN 'written in ' || l.lanname || ', which can reach outside the database'
  -- The account that builds a copy isn't a superuser, so it can't give a function more rights.
  WHEN p.proleakproof THEN 'only a superuser can mark a function as leakproof'
  WHEN EXISTS (SELECT FROM unnest(p.proconfig) own (line)
               LEFT JOIN pg_settings s ON s.name = split_part(own.line, '=', 1)
               WHERE own.line ~ '^[^=]*[.]' OR s.context IN ('superuser', 'superuser-backend'))
    THEN 'only a superuser can give it the settings it has'
  END AS reason) x
-- Not those an extension brings, or PostgreSQL itself for a new range type.
WHERE x.reason IS NOT NULL AND ${USER_SCHEMA} AND NOT EXISTS (
  SELECT FROM pg_depend e
  WHERE e.classid = 'pg_proc'::regclass AND e.objid = p.oid AND e.deptype IN ('e', 'i'))
UNION ALL
SELECT 'pg_cast', c.oid::bigint::float8, 0, 'only a superuser can create a cast without a function', false
FROM pg_cast c WHERE c.castmethod = 'b' AND c.oid >= ${FIRST} AND NOT EXISTS (
  SELECT FROM pg_depend e
  WHERE e.classid = 'pg_cast'::regclass AND e.objid = c.oid AND e.deptype = 'e')
UNION ALL
SELECT 'pg_constraint', k.oid::bigint::float8, 0,
       'the source doesn''t check it, so its rows may point nowhere', true
FROM pg_constraint k
WHERE k.contype = 'f' AND NOT (k.convalidated AND coalesce((to_jsonb(k) ->> 'conenforced')::boolean, true))`;

const SUPPORTED_CATALOGS = [
  'pg_attrdef',
  'pg_cast',
  'pg_class',
  'pg_collation',
  'pg_constraint',
  'pg_extension',
  'pg_namespace',
  'pg_operator',
  'pg_policy',
  'pg_proc',
  'pg_rewrite',
  'pg_statistic_ext',
  'pg_trigger',
  'pg_type',
];

const NAMES = `
SELECT f.classid::regclass::text AS catalog, f.oid::bigint::float8 AS oid, f."column", o.type AS kind,
       o.identity AS name
FROM (
  SELECT d.classid, d.objid AS oid, d.objsubid AS "column"
  FROM pg_depend d WHERE d.objid >= ${FIRST} AND NOT EXISTS (
    SELECT FROM pg_depend e
    WHERE e.classid = d.classid AND e.objid = d.objid AND e.deptype = 'e')
  UNION SELECT 'pg_extension'::regclass, oid, 0 FROM pg_extension WHERE oid >= ${FIRST}
  UNION SELECT 'pg_namespace'::regclass, oid, 0 FROM pg_namespace WHERE oid >= ${FIRST}
) f, pg_identify_object(f.classid, f.oid, f."column") o
WHERE o.identity IS NOT NULL`;

interface Edge extends ObjectId {
  mutual: boolean;
  onCatalog: string;
  onOid: number;
  onColumn: number;
}

/** Reads what each object needs, from the catalogs alone. */
export async function readObjects(
  client: pg.Client,
  allowedExtensions: ReadonlySet<string>,
): Promise<SchemaObjects> {
  const rows = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    (await client.query<T>(text, values)).rows;
  const byOid = <T extends { oid: number }>(list: T[]) =>
    new Map(list.map(({ oid, ...rest }) => [oid, rest]));

  const types = await rows<{
    oid: number;
    schema: string;
    name: string;
    labels: string[] | null;
  }>(TYPES);
  return {
    relations: byOid(await rows<Relation & { oid: number }>(RELATIONS)),
    types: new Map(types.map(({ oid, schema, name }) => [oid, { schema, name }])),
    labels: new Map(types.flatMap(({ oid, labels }) => (labels ? [[oid, labels]] : []))),
    defaults: byOid(
      await rows<{ oid: number; relation: number; column: string; generated: boolean }>(DEFAULTS),
    ),
    checks: byOid(
      await rows<{ oid: number; relation: number; type: number; name: string }>(CHECKS),
    ),
    dependencies: (await rows<Edge>(DEPENDENCIES)).map(
      ({ onCatalog, onOid, onColumn, mutual, ...object }) => ({
        object,
        needs: { catalog: onCatalog, oid: onOid, column: onColumn },
        mutual,
      }),
    ),
    unsupported: await rows(UNSUPPORTED, [[...allowedExtensions], SUPPORTED_CATALOGS]),
    names: new Map(
      (await rows<ObjectId & { kind: string; name: string }>(NAMES)).map(
        ({ kind, name, ...object }) => [objectKey(object), { kind, name }],
      ),
    ),
  };
}
