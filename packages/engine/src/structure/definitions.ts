import type pg from 'pg';

/** A piece of the structure that can hold a value someone typed (BR-14, ADR-017). */
export interface Definition {
  kind: string;
  /** Names the object, without any part of its text. */
  identity: string;
  /** Can hold personal data: never stored, logged or shown. */
  text: string;
}

const USER_SCHEMA = `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`;
const own = (catalog: string, id: string) => `NOT EXISTS (
  SELECT FROM pg_depend d
  WHERE d.classid = '${catalog}'::regclass AND d.objid = ${id} AND d.deptype = 'e')`;
const table = `format('%s.%s', n.nspname, c.relname)`;

/**
 * Every kind of BR-14. PostgreSQL prints each one itself, because it stores most of them in a
 * parsed form that a text search can't read.
 */
const QUERY = `
SELECT CASE WHEN a.attgenerated = '' THEN 'default' ELSE 'generated column' END AS kind,
       format('%s.%s.%s', n.nspname, c.relname, a.attname) AS identity,
       pg_get_expr(x.adbin, x.adrelid) AS text
FROM pg_attrdef x
JOIN pg_attribute a ON a.attrelid = x.adrelid AND a.attnum = x.adnum
JOIN pg_class c ON c.oid = x.adrelid JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE ${USER_SCHEMA} AND ${own('pg_class', 'c.oid')}
UNION ALL
SELECT CASE k.contype WHEN 'x' THEN 'exclusion' ELSE 'check' END,
       format('%s on %s.%s', k.conname, n.nspname, c.relname), pg_get_constraintdef(k.oid)
FROM pg_constraint k
JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE k.contype IN ('c', 'x') AND ${USER_SCHEMA} AND ${own('pg_class', 'c.oid')}
UNION ALL
SELECT 'domain', format('%s.%s', n.nspname, t.typname),
       concat_ws(E'\\n', t.typdefault,
         (SELECT string_agg(pg_get_constraintdef(k.oid), E'\\n' ORDER BY k.conname)
          FROM pg_constraint k WHERE k.contypid = t.oid))
FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE t.typtype = 'd' AND ${USER_SCHEMA} AND ${own('pg_type', 't.oid')}
UNION ALL
SELECT 'enum', format('%s.%s', n.nspname, t.typname),
       (SELECT string_agg(e.enumlabel, E'\\n' ORDER BY e.enumsortorder)
        FROM pg_enum e WHERE e.enumtypid = t.oid)
FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE t.typtype = 'e' AND ${USER_SCHEMA} AND ${own('pg_type', 't.oid')}
UNION ALL
SELECT 'index', format('%s.%s', n.nspname, c.relname), pg_get_indexdef(c.oid)
FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (i.indexprs IS NOT NULL OR i.indpred IS NOT NULL) AND ${USER_SCHEMA}
  AND ${own('pg_class', 'i.indrelid')}
UNION ALL
SELECT 'partition', ${table},
       concat_ws(E'\\n', pg_get_expr(c.relpartbound, c.oid),
         CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (c.relispartition OR c.relkind = 'p') AND c.relkind IN ('r', 'p', 'f') AND ${USER_SCHEMA}
  AND ${own('pg_class', 'c.oid')}
UNION ALL
SELECT 'statistics', format('%s.%s', n.nspname, s.stxname), pg_get_statisticsobjdef(s.oid)
FROM pg_statistic_ext s JOIN pg_namespace n ON n.oid = s.stxnamespace
WHERE s.stxexprs IS NOT NULL AND ${USER_SCHEMA}
UNION ALL
SELECT CASE c.relkind WHEN 'm' THEN 'materialized view' ELSE 'view' END, ${table},
       pg_get_viewdef(c.oid)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('v', 'm') AND ${USER_SCHEMA} AND ${own('pg_class', 'c.oid')}
UNION ALL
SELECT 'rule', format('%s on %s.%s', r.rulename, n.nspname, c.relname), pg_get_ruledef(r.oid)
FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE r.rulename <> '_RETURN' AND ${USER_SCHEMA} AND ${own('pg_class', 'c.oid')}
UNION ALL
SELECT CASE p.prokind WHEN 'a' THEN 'aggregate' WHEN 'p' THEN 'procedure' ELSE 'function' END,
       p.oid::regprocedure::text,
       CASE WHEN p.prokind = 'a' THEN concat_ws(E'\\n', g.agginitval, g.aggminitval)
            ELSE pg_get_functiondef(p.oid) END
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
LEFT JOIN pg_aggregate g ON g.aggfnoid = p.oid
WHERE ${USER_SCHEMA} AND ${own('pg_proc', 'p.oid')}
UNION ALL
SELECT 'trigger', format('%s on %s.%s', t.tgname, n.nspname, c.relname), pg_get_triggerdef(t.oid)
FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE NOT t.tgisinternal AND t.tgparentid = 0 AND ${USER_SCHEMA} AND ${own('pg_class', 'c.oid')}
UNION ALL
SELECT 'policy', format('%s on %s.%s', p.polname, n.nspname, c.relname),
       concat_ws(E'\\n', pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE ${USER_SCHEMA} AND ${own('pg_class', 'c.oid')}
ORDER BY 1, 2`;

export async function readDefinitions(client: pg.Client): Promise<Definition[]> {
  const { rows } = await client.query<{ kind: string; identity: string; text: string | null }>(
    QUERY,
  );
  return rows.flatMap(({ kind, identity, text }) => (text ? [{ kind, identity, text }] : []));
}
