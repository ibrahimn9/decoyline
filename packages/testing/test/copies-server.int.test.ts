import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { failureCode, startPostgres, urlFor, withClient } from '../src/index.ts';
import type { TestPostgres } from '../src/index.ts';

const LOCK_DOWN = fileURLToPath(
  new URL('../../../infra/compose/copies-init/10-lock-down.sh', import.meta.url),
);
const REFUSED = '42501';

let server: TestPostgres;
let workerUrl: string;

beforeAll(async () => {
  server = await startPostgres({
    initScripts: [LOCK_DOWN],
    // Quotes prove that the script passes the password safely.
    environment: { COPIES_WORKER_PASSWORD: `it's "odd"` },
  });
  workerUrl = urlFor(server.adminUrl, { user: 'decoyline_copies', password: `it's "odd"` });
});
afterAll(async () => {
  await server.stop();
});

const open = (url: string) => failureCode(withClient(url, (client) => client.query('SELECT 1')));

describe('the copies server after installation (LLD 5 §3)', () => {
  it("closes postgres and template1 to a copy's account", async () => {
    await withClient(workerUrl, (worker) =>
      worker.query("CREATE ROLE dl_u_test LOGIN PASSWORD 'x' NOCREATEDB NOCREATEROLE"),
    );
    const url = urlFor(server.adminUrl, { user: 'dl_u_test', password: 'x' });
    for (const database of ['postgres', 'template1']) {
      expect(await open(urlFor(url, { database })), database).toBe(REFUSED);
    }
  });

  it('gives the worker an account that can create databases and roles, and is no superuser', async () => {
    await withClient(workerUrl, async (worker) => {
      const { rows } = await worker.query(
        `SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolreplication
         FROM pg_roles WHERE rolname = current_user`,
      );
      expect(rows).toEqual([
        {
          rolsuper: false,
          rolcreatedb: true,
          rolcreaterole: true,
          rolbypassrls: false,
          rolreplication: false,
        },
      ]);
      await worker.query('CREATE DATABASE dl_c_test TEMPLATE template0');
      await worker.query('DROP DATABASE dl_c_test');
    });
    expect(await open(urlFor(workerUrl, { database: 'template1' }))).toBe(REFUSED);
  });
});
