import { appendFile, cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { failureCode, urlFor, withClient } from '@decoyline/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { migrate } from '../src/index.ts';
import { PASSWORDS, apiUrl, startMetaServer, workerUrl } from './support.ts';
import type { MetaServer } from './support.ts';

const SOURCE = fileURLToPath(new URL('../migrations/', import.meta.url));
const ALL = [
  '0001_schema.sql',
  '0002_privileges.sql',
  '0003_discovery.sql',
  '0004_jobs.sql',
  '0005_tls_authority.sql',
  '0006_slices.sql',
  '0007_masks.sql',
  '0008_refreshes.sql',
  '0009_copies.sql',
  '0010_people.sql',
  '0011_disable_people.sql',
  '0012_sources.sql',
  '0013_rules_state.sql',
  '0014_refresh_tokens.sql',
  '0015_idempotency.sql',
  '0016_default_limits.sql',
  '0017_examples.sql',
];

let server: MetaServer;
let url: string;

beforeAll(async () => {
  server = await startMetaServer();
});
beforeEach(async () => {
  url = await server.createDatabase();
});
afterAll(async () => {
  await server.stop();
});

const run = (directory?: URL) =>
  migrate({ url, passwords: PASSWORDS, ...(directory ? { directory } : {}) });

/** A copy of the real migrations, changed by `change`. */
async function changedMigrations(change: (path: string) => Promise<void>): Promise<URL> {
  const path = await mkdtemp(join(tmpdir(), 'decoyline-migrations-'));
  await cp(SOURCE, path, { recursive: true });
  await change(path);
  return pathToFileURL(`${path}/`);
}

const tableNames = () =>
  withClient(url, async (admin) => {
    const { rows } = await admin.query<{ name: string; owner: string }>(
      `SELECT tablename AS name, tableowner AS owner FROM pg_tables
       WHERE schemaname = 'public' ORDER BY 1`,
    );
    return rows;
  });

describe('migrate (tech spec §3)', () => {
  it('applies each migration once, also when two runs start together', async () => {
    const [first, second] = await Promise.all([run(), run()]);
    expect([...first.applied, ...second.applied]).toEqual(ALL);
    expect(await run()).toEqual({ applied: [], alreadyApplied: ALL.length });

    const tables = await tableNames();
    expect(tables).toHaveLength(24); // the 21 of LLD 1, two of M6 and schema_migrations
    expect(new Set(tables.map(({ owner }) => owner))).toEqual(new Set(['decoyline_owner']));
  });

  it('refuses an edited migration, and a database newer than itself', async () => {
    await run();
    const edited = await changedMigrations((path) => appendFile(join(path, ALL[0] ?? ''), '--\n'));
    await expect(run(edited)).rejects.toThrow('0001_schema.sql was edited after it ran');

    const older = await changedMigrations((path) => rm(join(path, ALL.at(-1) ?? '')));
    await expect(run(older)).rejects.toThrow(/has 0017_examples\.sql, but this version/);
  });

  it('keeps nothing of a failed migration', async () => {
    const broken = await changedMigrations((path) =>
      writeFile(join(path, '9999_broken.sql'), 'CREATE TABLE half (id int); SELECT 1/0;'),
    );
    await expect(run(broken)).rejects.toThrow('9999_broken.sql failed, nothing of it was kept');
    expect((await tableNames()).map(({ name }) => name)).not.toContain('half');
    expect(await run()).toEqual({ applied: [], alreadyApplied: ALL.length });
  });

  it("works with the database's owner instead of a superuser", async () => {
    const database = new URL(url).pathname.slice(1);
    await withClient(url, async (admin) => {
      // The accounts of the other tests belong to the superuser, so start without them.
      await admin.query('DROP OWNED BY decoyline_owner, decoyline_api, decoyline_worker');
      await admin.query("CREATE ROLE installer LOGIN CREATEROLE PASSWORD 'x'");
      await admin.query(
        'GRANT decoyline_owner, decoyline_api, decoyline_worker TO installer WITH ADMIN OPTION',
      );
      const { rows } = await admin.query<{ statement: string }>(
        "SELECT format('ALTER DATABASE %I OWNER TO installer', $1::text) AS statement",
        [database],
      );
      await admin.query(rows[0]?.statement ?? '');
    });
    const result = await migrate({
      url: urlFor(url, { user: 'installer', password: 'x' }),
      passwords: PASSWORDS,
    });
    expect(result.applied).toEqual(ALL);
  });

  it('opens the database to the two accounts and nobody else', async () => {
    await run();
    await withClient(url, (admin) => admin.query("CREATE ROLE stranger LOGIN PASSWORD 'x'"));
    const open = (address: string) =>
      failureCode(withClient(address, (client) => client.query('SELECT 1')));
    expect(await open(apiUrl(url))).toBeUndefined();
    expect(await open(workerUrl(url))).toBeUndefined();
    expect(await open(urlFor(url, { user: 'stranger', password: 'x' }))).toBe('42501');
  });
});
