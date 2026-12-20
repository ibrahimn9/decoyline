import type pg from 'pg';

import { ALLOWED_EXTENSIONS } from '../types.ts';

/** Something of the source that no copy will have (FR-SRC-04). */
export interface NotCopied {
  kind: string;
  /** Its name, or how many there are when names would say nothing. */
  name: string;
  reason: string;
}

const USER_SCHEMA = `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`;

const QUERY = `
WITH extension_objects AS (
  SELECT classid, objid FROM pg_depend WHERE deptype = 'e'
)
SELECT kind, name, reason FROM (
  SELECT 'extension' AS kind, extname::text AS name,
         'not on the list of extensions a copy may have' AS reason
  FROM pg_extension WHERE extname <> ALL ($1::text[])
  UNION ALL
  SELECT 'table', format('%s.%s', n.nspname, c.relname), 'belongs to the extension ' || e.extname
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
  JOIN pg_extension e ON e.oid = d.refobjid
  WHERE c.relkind IN ('r', 'p')
  UNION ALL
  SELECT 'foreign table', format('%s.%s', n.nspname, c.relname), 'its rows are on another server'
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'f'
  UNION ALL
  SELECT 'foreign server', srvname::text, 'its address can hold secrets' FROM pg_foreign_server
  UNION ALL
  SELECT 'foreign data wrapper', fdwname::text, 'its options can hold secrets'
  FROM pg_foreign_data_wrapper w
  WHERE NOT EXISTS (SELECT FROM extension_objects x
                    WHERE x.classid = 'pg_foreign_data_wrapper'::regclass AND x.objid = w.oid)
  UNION ALL
  SELECT 'user mappings', count(*)::text, 'they hold passwords' FROM pg_user_mappings
  UNION ALL
  SELECT 'event trigger', evtname::text, 'it would run in every copy' FROM pg_event_trigger
  UNION ALL
  SELECT 'publication', pubname::text, 'a copy sends its changes to nobody' FROM pg_publication
  UNION ALL
  SELECT 'subscription', subname::text, 'it holds the password of another server'
  FROM pg_subscription WHERE subdbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  UNION ALL
  SELECT 'large objects', count(*)::text, 'files can''t be checked' FROM pg_largeobject_metadata
  UNION ALL
  SELECT 'comments', count(*)::text, 'free text written by people'
  FROM pg_description d
  WHERE d.objoid >= 16384 AND NOT EXISTS (
    SELECT FROM extension_objects x WHERE x.classid = d.classoid AND x.objid = d.objoid)
  UNION ALL
  SELECT 'security labels', count(*)::text, 'they belong to the source''s server' FROM pg_seclabel
  UNION ALL
  SELECT 'settings of the database', count(*)::text, 'they can hold secrets'
  FROM pg_db_role_setting
  WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
  UNION ALL
  SELECT 'text search configuration', format('%s.%s', n.nspname, c.cfgname), 'not supported yet'
  FROM pg_ts_config c JOIN pg_namespace n ON n.oid = c.cfgnamespace
  WHERE ${USER_SCHEMA} AND NOT EXISTS (
    SELECT FROM extension_objects x WHERE x.classid = 'pg_ts_config'::regclass AND x.objid = c.oid)
  UNION ALL
  SELECT 'function', p.oid::regprocedure::text,
         'written in ' || l.lanname || ', which can reach outside the database'
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
  WHERE ${USER_SCHEMA} AND NOT l.lanpltrusted AND l.lanname <> 'internal' AND NOT EXISTS (
    SELECT FROM extension_objects x WHERE x.classid = 'pg_proc'::regclass AND x.objid = p.oid)
  UNION ALL
  SELECT 'foreign key', format('%s on %s', k.conname, k.conrelid::regclass),
         'the source doesn''t check it, so its rows may point nowhere'
  FROM pg_constraint k
  WHERE k.contype = 'f' AND k.conparentid = 0
    AND NOT (k.convalidated AND coalesce((to_jsonb(k) ->> 'conenforced')::boolean, true))
) found
WHERE name <> '0'
ORDER BY kind, name`;

export async function readNotCopied(client: pg.Client): Promise<NotCopied[]> {
  return (await client.query<NotCopied>(QUERY, [[...ALLOWED_EXTENSIONS]])).rows;
}
