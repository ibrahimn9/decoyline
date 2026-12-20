import { withClient } from '@decoyline/testing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { changeDefaultLimits, findSource, migrate, readDefaultLimits } from '../src/index.ts';
import { PASSWORDS, apiUrl, startMetaServer, workerUrl } from './support.ts';
import type { MetaServer } from './support.ts';

let server: MetaServer;
let url: string;
let api: pg.Pool;
let worker: pg.Pool;

beforeAll(async () => {
  server = await startMetaServer();
  url = await server.createDatabase();
  await migrate({ url, passwords: PASSWORDS });
  api = new pg.Pool({ connectionString: apiUrl(url), max: 2 });
  worker = new pg.Pool({ connectionString: workerUrl(url), max: 2 });
}, 120_000);
afterAll(async () => {
  await api.end();
  await worker.end();
  await server.stop();
});

describe('default limits (ADR-026)', () => {
  it('reach the worker under the limits a source chose itself', async () => {
    const ids = await withClient(url, async (admin) => {
      const { rows } = await admin.query<{ person: string; source: string }>(`
        WITH p AS (INSERT INTO people (email, name) VALUES ('ada@example.com', 'Ada') RETURNING id),
        s AS (INSERT INTO sources (name, host, port, database, username, sealed_password, settings)
              VALUES ('shop', 'db.example.com', 5432, 'shop', 'reader', '\\x01',
                      '{"minutes": 20, "language": "fr"}')
              RETURNING id)
        SELECT p.id AS person, s.id AS source FROM p, s`);
      return rows[0];
    });
    await changeDefaultLimits(api, ids?.person ?? '', { minutes: 90, connections: 2 });
    expect(await readDefaultLimits(api)).toEqual({ minutes: 90, connections: 2 });
    const source = await findSource(worker, ids?.source ?? '');
    expect(source?.settings).toEqual({ minutes: 20, connections: 2, language: 'fr' });
  });
});
