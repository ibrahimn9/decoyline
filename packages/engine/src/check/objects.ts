import type pg from 'pg';

import type { Findings } from './report.ts';
import { ALLOWED_EXTENSIONS } from '../structure/index.ts';

/**
 * Everything in the master that may never be in a copy (BR-14, BR-15), whatever the steps before
 * this one did. Objects that belong to an allowed extension came with the server itself.
 */
const UNWANTED = `
WITH member AS (SELECT classid, objid FROM pg_depend WHERE deptype = 'e')
SELECT * FROM (
  SELECT 'foreign table' AS kind, oid::regclass::text AS name FROM pg_class WHERE relkind = 'f'
  UNION ALL SELECT 'foreign server', srvname::text FROM pg_foreign_server
  UNION ALL SELECT 'foreign data wrapper', fdwname::text FROM pg_foreign_data_wrapper
  UNION ALL SELECT 'user mapping', srvname::text FROM pg_user_mappings
  UNION ALL SELECT 'publication', pubname::text FROM pg_publication
  UNION ALL SELECT 'subscription', subname::text FROM pg_subscription
    WHERE subdbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  UNION ALL SELECT 'event trigger', evtname::text FROM pg_event_trigger
  UNION ALL SELECT 'large object', oid::text FROM pg_largeobject_metadata
  UNION ALL SELECT 'security label', objoid::text FROM pg_seclabel
  UNION ALL SELECT 'comment', classoid::regclass::text FROM pg_description d
    WHERE objoid >= 16384 AND classoid <> 'pg_extension'::regclass
      AND NOT EXISTS (SELECT FROM member m WHERE m.classid = d.classoid AND m.objid = d.objoid)
  UNION ALL SELECT 'extension', extname::text FROM pg_extension WHERE extname <> ALL ($1::text[])
  UNION ALL SELECT 'function in another language', p.oid::regprocedure::text
    FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
    WHERE p.oid >= 16384 AND l.lanname NOT IN ('sql', 'plpgsql') AND p.prokind <> 'a'
      -- PostgreSQL makes the functions of a range itself, together with the type.
      AND NOT EXISTS (SELECT FROM pg_depend d
                      WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid
                        AND d.refclassid = 'pg_type'::regclass AND d.deptype IN ('a', 'i'))
      AND NOT EXISTS (SELECT FROM member m WHERE m.classid = 'pg_proc'::regclass AND m.objid = p.oid)
  UNION ALL SELECT 'function with the rights of its owner', p.oid::regprocedure::text
    FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid >= 16384 AND p.prosecdef AND r.rolsuper
      AND NOT EXISTS (SELECT FROM member m WHERE m.classid = 'pg_proc'::regclass AND m.objid = p.oid)
  UNION ALL SELECT 'setting of a role or database', coalesce(setrole::regrole::text, 'all')
    FROM pg_db_role_setting
    WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
) unwanted ORDER BY 1, 2`;

/** C6: only kinds of object from the allow list. */
export async function checkObjects(client: pg.Client, findings: Findings): Promise<void> {
  const { rows } = await client.query<{ kind: string; name: string }>(UNWANTED, [
    ['plpgsql', ...ALLOWED_EXTENSIONS],
  ]);
  for (const { kind, name } of rows) {
    findings.add('object', name, `A ${kind} may never be in a copy.`);
  }
}

/** C4: PostgreSQL has checked every foreign key. One that the source doesn't check isn't copied. */
export async function checkLinks(client: pg.Client, findings: Findings): Promise<void> {
  const { rows } = await client.query<{ table: string; name: string }>(
    `SELECT format('%s.%s', n.nspname, c.relname) AS "table", k.conname::text AS name
     FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE k.contype = 'f'
       AND NOT (k.convalidated AND coalesce((to_jsonb(k) ->> 'conenforced')::boolean, true))
     ORDER BY 1, 2`,
  );
  for (const { table, name } of rows) {
    findings.add('link', table, `PostgreSQL didn’t check the link ${name}.`);
  }
}
