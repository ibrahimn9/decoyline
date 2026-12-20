import type pg from 'pg';

/** One right the source account has and must not have (BR-01). */
export interface AccountProblem {
  /** In words, naming the object: never a value. */
  problem: string;
  /** SQL for an admin to run on the source, when one statement is enough. We never run it. */
  fix: string | null;
}

/** Enough to act on; an application's own account would give thousands. */
const MOST_PROBLEMS = 100;

/**
 * Everything the account may do beyond reading (BR-01, ADR-016). It is an allow list: a right or
 * a built-in role that isn't named here is refused, so one that a future PostgreSQL adds is
 * refused until we have looked at it.
 *
 * Rights are read from the access lists themselves. `has_table_privilege` would miss rights on
 * single columns, and rights of a role the account must first switch to.
 */
const PROBLEMS = `
WITH me AS (
  SELECT oid, rolname, rolsuper FROM pg_roles WHERE rolname = current_user
),
-- The account, and every role it is a member of, whether it inherits from it or can switch to it.
account AS (
  SELECT r.* FROM pg_roles r, me
  WHERE r.oid = me.oid OR (NOT me.rolsuper AND pg_has_role(me.oid, r.oid, 'MEMBER'))
),
-- Every access list in this database and on the server. Where there is none, only the owner has
-- rights (and PUBLIC harmless ones), and owners are refused below.
granted AS (
  SELECT CASE c.relkind WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END AS kind,
         format('%I.%I', n.nspname, c.relname) AS name, NULL AS part, a.*
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
  -- PostgreSQL itself lets everyone do this one. It only changes the session's own settings.
  WHERE NOT (c.oid = 'pg_catalog.pg_settings'::regclass AND a.privilege_type = 'UPDATE')
  UNION ALL
  SELECT 'TABLE', format('%I.%I', n.nspname, c.relname), format('%I', t.attname), a.*
  FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(t.attacl) a
  UNION ALL
  SELECT 'SCHEMA', format('%I', nspname), NULL, a.* FROM pg_namespace, aclexplode(nspacl) a
  UNION ALL
  SELECT 'DATABASE', format('%I', datname), NULL, a.*
  FROM pg_database, aclexplode(datacl) a WHERE datname = current_database()
  UNION ALL
  SELECT 'TABLESPACE', format('%I', spcname), NULL, a.* FROM pg_tablespace, aclexplode(spcacl) a
  UNION ALL
  SELECT 'FOREIGN DATA WRAPPER', format('%I', fdwname), NULL, a.*
  FROM pg_foreign_data_wrapper, aclexplode(fdwacl) a
  UNION ALL
  SELECT 'FOREIGN SERVER', format('%I', srvname), NULL, a.*
  FROM pg_foreign_server, aclexplode(srvacl) a
  UNION ALL
  SELECT 'LARGE OBJECT', oid::text, NULL, a.* FROM pg_largeobject_metadata, aclexplode(lomacl) a
  UNION ALL
  SELECT 'PARAMETER', parname, NULL, a.* FROM pg_parameter_acl, aclexplode(paracl) a
  UNION ALL
  -- Built-in functions PostgreSQL keeps for superusers: reading files, ending sessions…
  SELECT 'FUNCTION', p.oid::regprocedure::text, NULL, a.*
  FROM pg_proc p, aclexplode(p.proacl) a JOIN account r ON r.oid = a.grantee
  WHERE p.pronamespace = 'pg_catalog'::regnamespace AND r.rolname !~ '^pg_'
),
allowed (kind, privilege) AS (
  VALUES ('TABLE', 'SELECT'), ('SEQUENCE', 'SELECT'), ('LARGE OBJECT', 'SELECT'),
         ('SCHEMA', 'USAGE'), ('DATABASE', 'CONNECT'), ('DATABASE', 'TEMPORARY')
),
problems AS (
  SELECT 1 AS rank,
         CASE WHEN r.oid = me.oid THEN format('The account has %s', x.name)
              ELSE format('The account can become %I, which has %s', r.rolname, x.name) END AS problem,
         CASE WHEN r.oid = me.oid THEN format('ALTER ROLE %I NO%s;', r.rolname, x.name) END AS fix
  FROM account r, me, LATERAL (VALUES
    ('SUPERUSER', r.rolsuper), ('CREATEROLE', r.rolcreaterole),
    ('CREATEDB', r.rolcreatedb), ('REPLICATION', r.rolreplication)) AS x (name, present)
  WHERE x.present
  UNION ALL
  SELECT 2, format('The account is a member of %I', role.rolname),
         format('REVOKE %I FROM %I;', role.rolname, r.rolname)
  FROM pg_auth_members m JOIN account r ON r.oid = m.member JOIN pg_roles role ON role.oid = m.roleid
  WHERE role.rolname ~ '^pg_' AND role.rolname NOT IN
    ('pg_read_all_data', 'pg_read_all_settings', 'pg_read_all_stats', 'pg_stat_scan_tables', 'pg_monitor')
  UNION ALL
  SELECT 3, format('The account can give %I to others', role.rolname),
         format('REVOKE ADMIN OPTION FOR %I FROM %I;', role.rolname, r.rolname)
  FROM pg_auth_members m JOIN account r ON r.oid = m.member JOIN pg_roles role ON role.oid = m.roleid
  WHERE m.admin_option
  UNION ALL
  SELECT 4, format('%s owns %s', quote_ident(r.rolname), pg_describe_object(d.classid, d.objid, d.objsubid)),
         NULL
  FROM pg_shdepend d JOIN account r ON r.oid = d.refobjid
  WHERE d.refclassid = 'pg_authid'::regclass AND d.deptype = 'o'
    AND d.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
  UNION ALL
  SELECT 5,
         format('%s can %s %s %s%s%s', CASE WHEN g.grantee = 0 THEN 'Everyone' ELSE quote_ident(r.rolname) END,
                g.privilege_type, lower(g.kind), g.name, coalesce('.' || g.part, ''),
                CASE WHEN a.kind IS NOT NULL THEN ', and give that right to others' ELSE '' END),
         format('REVOKE %s%s%s ON %s %s FROM %s;',
                CASE WHEN a.kind IS NOT NULL THEN 'GRANT OPTION FOR ' ELSE '' END,
                g.privilege_type, coalesce(' (' || g.part || ')', ''), g.kind, g.name,
                CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END)
  FROM granted g
  LEFT JOIN account r ON r.oid = g.grantee
  LEFT JOIN allowed a ON a.kind = g.kind AND a.privilege = g.privilege_type
  WHERE (g.grantee = 0 OR r.oid IS NOT NULL) AND (a.kind IS NULL OR g.is_grantable)
    AND NOT (SELECT rolsuper FROM me)
)
SELECT problem, fix FROM problems GROUP BY rank, problem, fix ORDER BY rank, problem LIMIT $1`;

/** Empty when the account can only read. Anything else means: don't use this source. */
export async function findAccountProblems(client: pg.Client): Promise<AccountProblem[]> {
  const { rows } = await client.query<AccountProblem>(PROBLEMS, [MOST_PROBLEMS]);
  return rows;
}
