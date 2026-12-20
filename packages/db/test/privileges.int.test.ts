import { failureCode, withClient } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrate } from '../src/index.ts';
import { PASSWORDS, apiUrl, startMetaServer, workerUrl } from './support.ts';
import type { MetaServer } from './support.ts';

const REFUSED = '42501'; // insufficient_privilege

let server: MetaServer;
let url: string;

beforeAll(async () => {
  server = await startMetaServer();
  url = await server.createDatabase();
  await migrate({ url, passwords: PASSWORDS });
  await withClient(url, (admin) =>
    admin.query(`
      INSERT INTO people (email, name) VALUES ('ada@example.com', 'Ada Example');
      INSERT INTO sources (name, host, port, database, username, sealed_password, sealed_mask_key)
        VALUES ('shop', 'db.example.com', 5432, 'shop', 'reader', '\\x01', '\\x02');
      INSERT INTO rule_versions (source_id, version, rules) SELECT id, 1, '{}' FROM sources;
      INSERT INTO history (action, subject) VALUES ('source.created', 'shop');
    `),
  );
});
afterAll(async () => {
  await server.stop();
});

const asApi = (statement: string) =>
  failureCode(withClient(apiUrl(url), (client) => client.query(statement)));
const asWorker = (statement: string) =>
  failureCode(withClient(workerUrl(url), (client) => client.query(statement)));

type Right = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';
const LETTERS: Record<Right, string> = { SELECT: 'S', INSERT: 'I', UPDATE: 'U', DELETE: 'D' };

/**
 * Every table, with the rights of api and worker. A small letter means only some columns. A new
 * table must be added here, which makes its rights a decision and not an accident.
 */
const EXPECTED: Record<string, [api: string, worker: string]> = {
  api_tokens: ['SIu', ''],
  checks: ['S', 'SI'],
  column_rules: ['SIU', 'SiU'],
  copies: ['s', 'SU'],
  default_limits: ['Su', 'S'],
  history: ['SI', 'I'],
  idempotency_keys: ['SIUD', 'SD'],
  invitations: ['SIUD', ''],
  link_rules: ['SIUD', 'S'],
  object_rules: ['SIUD', 'S'],
  people: ['SIU', 's'],
  plans: ['S', 'Su'],
  refresh_tables: ['S', 'SIU'],
  refreshes: ['S', 'SU'],
  rule_versions: ['s', 'S'],
  schema_migrations: ['', ''],
  sessions: ['SIUD', ''],
  slice_rules: ['sIU', 'S'],
  source_columns: ['S', 'SIUD'],
  source_links: ['SID', 'SIUD'],
  source_objects: ['S', 'SIUD'],
  source_roles: ['SIUD', ''],
  source_tables: ['S', 'SIUD'],
  sources: ['siu', 'SuD'],
};

describe("the two accounts' rights (LLD 1)", () => {
  it('are exactly the ones listed here, for every table', async () => {
    const actual = await withClient(url, async (admin) => {
      const { rows } = await admin.query<{
        name: string;
        account: string;
        kind: Right;
        whole: boolean;
        some: boolean;
      }>(`
        SELECT c.relname AS name, a.account, k.kind,
               has_table_privilege(a.account, c.oid, k.kind) AS whole,
               k.kind <> 'DELETE' AND has_any_column_privilege(a.account, c.oid,
                 CASE k.kind WHEN 'DELETE' THEN 'SELECT' ELSE k.kind END) AS some
        FROM pg_class c
        CROSS JOIN (VALUES ('decoyline_api'), ('decoyline_worker')) AS a(account)
        CROSS JOIN (VALUES (1, 'SELECT'), (2, 'INSERT'), (3, 'UPDATE'), (4, 'DELETE')) AS k(n, kind)
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        ORDER BY c.relname, a.account, k.n`);
      const rights: Record<string, [string, string]> = {};
      for (const { name, account, kind, whole, some } of rows) {
        const entry = (rights[name] ??= ['', '']);
        const letter = LETTERS[kind];
        const text = whole ? letter : some ? letter.toLowerCase() : '';
        entry[account === 'decoyline_api' ? 0 : 1] += text;
      }
      return rights;
    });
    expect(actual).toEqual(EXPECTED);
  });

  it('hide exactly these columns of the tables each account can partly read', async () => {
    await withClient(url, async (admin) => {
      const { rows } = await admin.query<{ account: string; columns: string[] }>(`
        SELECT a.account, array_agg(c.relname || '.' || t.attname ORDER BY 1) AS columns
        FROM pg_class c
        JOIN pg_attribute t ON t.attrelid = c.oid AND t.attnum > 0 AND NOT t.attisdropped
        CROSS JOIN (VALUES ('decoyline_api'), ('decoyline_worker')) AS a(account)
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
          AND has_any_column_privilege(a.account, c.oid, 'SELECT')
          AND NOT has_column_privilege(a.account, c.oid, t.attnum, 'SELECT')
        GROUP BY a.account ORDER BY a.account`);
      expect(rows.map(({ account, columns }) => [account, columns.sort()])).toEqual([
        [
          'decoyline_api',
          [
            'copies.password_verifier',
            'rule_versions.sealed_always_include',
            'slice_rules.sealed_always_include',
            'sources.sealed_mask_key',
            'sources.sealed_password',
          ],
        ],
        [
          'decoyline_worker',
          [
            'people.created_at',
            'people.email',
            'people.is_admin',
            'people.name',
            'people.password_hash',
          ],
        ],
      ]);
    });
  });

  it('never include TRUNCATE, TRIGGER, REFERENCES, or creating anything', async () => {
    await withClient(url, async (admin) => {
      const { rows } = await admin.query(`
        SELECT a.account, c.relname
        FROM pg_class c CROSS JOIN (VALUES ('decoyline_api'), ('decoyline_worker')) AS a(account)
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
          AND has_table_privilege(a.account, c.oid, 'TRUNCATE, TRIGGER, REFERENCES, MAINTAIN')`);
      expect(rows).toEqual([]);
    });
    for (const attempt of [asApi, asWorker]) {
      expect(await attempt('CREATE TABLE x (id int)')).toBe(REFUSED);
      expect(await attempt('CREATE TEMP TABLE x (id int)')).toBe(REFUSED);
      expect(await attempt('CREATE SCHEMA x')).toBe(REFUSED);
      expect(await attempt('SET ROLE decoyline_owner')).toBe(REFUSED);
    }
  });

  it('let the api ask for work only through our own functions', async () => {
    await withClient(url, async (admin) => {
      const { rows } = await admin.query<{ account: string; name: string }>(`
        SELECT a.account, p.oid::regprocedure::text AS name
        FROM pg_proc p CROSS JOIN (VALUES ('decoyline_api'), ('decoyline_worker')) AS a(account)
        WHERE p.pronamespace IN ('public'::regnamespace, 'graphile_worker'::regnamespace)
          AND has_schema_privilege(a.account, p.pronamespace, 'USAGE')
          AND has_function_privilege(a.account, p.oid, 'EXECUTE')
          AND (a.account = 'decoyline_api' OR p.pronamespace = 'public'::regnamespace)
        ORDER BY 1, 2`);
      expect(rows).toEqual([
        { account: 'decoyline_api', name: 'add_tidy_job()' },
        {
          account: 'decoyline_api',
          name: 'change_copy(uuid,text,boolean,timestamp with time zone)',
        },
        { account: 'decoyline_api', name: 'current_rules(uuid)' },
        { account: 'decoyline_api', name: 'disable_person(uuid,uuid)' },
        {
          account: 'decoyline_api',
          name: 'request_copy(uuid,uuid,uuid,text,boolean,timestamp with time zone,text)',
        },
        { account: 'decoyline_api', name: 'request_copy_delete(uuid)' },
        { account: 'decoyline_api', name: 'request_copy_password(uuid,text)' },
        { account: 'decoyline_api', name: 'request_copy_reset(uuid)' },
        { account: 'decoyline_api', name: 'request_mask_key(uuid)' },
        { account: 'decoyline_api', name: 'request_plan(uuid)' },
        { account: 'decoyline_api', name: 'request_refresh(uuid,uuid,uuid)' },
        { account: 'decoyline_api', name: 'request_refresh_cancel(uuid)' },
        { account: 'decoyline_api', name: 'request_source_read(uuid)' },
        { account: 'decoyline_api', name: 'request_source_removal(uuid,uuid)' },
        { account: 'decoyline_api', name: 'request_withdraw(uuid,text)' },
        { account: 'decoyline_worker', name: 'current_rules(uuid)' },
        { account: 'decoyline_worker', name: 'request_plan(uuid)' },
        { account: 'decoyline_worker', name: 'request_refresh(uuid,uuid,uuid)' },
        { account: 'decoyline_worker', name: 'request_source_read(uuid)' },
      ]);
      await admin.query('SET ROLE decoyline_api');
      await admin.query('SELECT request_source_read(id) FROM sources');
      await admin.query('SELECT request_source_read(id) FROM sources');
      await admin.query('RESET ROLE');
      const jobs = await admin.query('SELECT task_identifier FROM graphile_worker.jobs');
      expect(jobs.rows).toEqual([{ task_identifier: 'read_source' }]);
    });
    for (const statement of [
      "SELECT graphile_worker.add_job('anything')",
      'SELECT * FROM graphile_worker.jobs',
      'SELECT * FROM graphile_worker._private_jobs',
    ]) {
      expect(await asApi(statement), statement).toBe(REFUSED);
    }
    expect(await asApi("SELECT request_source_read('019b0000-0000-7000-8000-000000000000')")).toBe(
      'P0002',
    );
    // A source without slice rules has nothing to count.
    expect(await asApi('SELECT request_plan(id) FROM sources')).toBe('P0002');
    expect(await asApi("INSERT INTO plans (source_id, state) SELECT id, 'done' FROM sources")).toBe(
      REFUSED,
    );
  });

  it('let the api store a sealed password but never read a sealed secret (ADR-011)', async () => {
    expect(await asApi("UPDATE sources SET sealed_password = '\\x03'")).toBeUndefined();
    expect(await asApi('SELECT name, host FROM sources')).toBeUndefined();
    for (const column of ['sealed_password', 'sealed_mask_key', '*']) {
      expect(await asApi(`SELECT ${column} FROM sources`), column).toBe(REFUSED);
    }
    expect(await asApi("UPDATE sources SET name = 'x' RETURNING sealed_password")).toBe(REFUSED);
    expect(await asApi("UPDATE sources SET sealed_mask_key = '\\x03'")).toBe(REFUSED);
    expect(await asWorker('SELECT sealed_password, sealed_mask_key FROM sources')).toBeUndefined();
  });

  it("keep people's details and sign-in data away from the worker", async () => {
    expect(await asWorker('SELECT id, disabled_at FROM people')).toBeUndefined();
    for (const query of [
      'SELECT email FROM people',
      'SELECT password_hash FROM people',
      'SELECT * FROM sessions',
      'SELECT * FROM api_tokens',
      'SELECT * FROM invitations',
    ]) {
      expect(await asWorker(query), query).toBe(REFUSED);
    }
  });

  it("don't let the api release a refresh or open a copy by itself", async () => {
    const from = 'FROM rule_versions';
    expect(
      await asApi(`INSERT INTO refreshes (source_id, rules_version, state)
                   SELECT source_id, version, 'released' ${from}`),
    ).toBe(REFUSED);
    expect(await asApi("UPDATE refreshes SET state = 'released'")).toBe(REFUSED);
    expect(
      await asApi("INSERT INTO checks (refresh_id, passed, report) VALUES (NULL, true, '{}')"),
    ).toBe(REFUSED);
    expect(await asApi("UPDATE copies SET state = 'ready'")).toBe(REFUSED);
    expect(await asApi('SELECT password_verifier FROM copies')).toBe(REFUSED);
    // Not even one that waits: it would have no job, and block the source.
    expect(
      await asApi(
        `INSERT INTO refreshes (source_id, rules_version) SELECT source_id, version ${from}`,
      ),
    ).toBe(REFUSED);
    expect(await asApi('SELECT request_refresh(id, NULL) FROM sources')).toBe('P0002');
  });

  it("don't let the worker decide about a new column (BR-10)", async () => {
    expect(
      await asWorker(
        "INSERT INTO column_rules (column_id, for_type, state) VALUES (NULL, 'text', 'kept')",
      ),
    ).toBe(REFUSED);
  });
});

describe('history is append only (FR-HIS-01)', () => {
  it('accepts new entries from both accounts', async () => {
    const add = "INSERT INTO history (action, subject) VALUES ('test.added', 'x')";
    expect(await asApi(add)).toBeUndefined();
    expect(await asWorker(add)).toBeUndefined();
  });

  it('refuses every change from both accounts', async () => {
    for (const attempt of [asApi, asWorker]) {
      for (const change of [
        "UPDATE history SET subject = 'x'",
        'DELETE FROM history',
        'TRUNCATE history',
        'ALTER TABLE history DISABLE TRIGGER ALL',
        'DROP TABLE history',
      ]) {
        expect(await attempt(change), change).toBe(REFUSED);
      }
    }
  });

  it('refuses changed or deleted rows even for the owner of the table', async () => {
    await withClient(url, async (admin) => {
      await admin.query('SET ROLE decoyline_owner');
      await expect(admin.query("UPDATE history SET subject = 'x'")).rejects.toThrow(
        'history is append only',
      );
      await expect(admin.query('DELETE FROM history')).rejects.toThrow('history is append only');
      await expect(admin.query("UPDATE rule_versions SET rules = '{}'")).rejects.toThrow(
        'rule_versions is append only',
      );
    });
  });
});
