import { randomUUID } from 'node:crypto';

import { withClient } from '@decoyline/testing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { claimKey, forgetOldKeys, keepAnswer, migrate, releaseKey } from '../src/index.ts';
import { PASSWORDS, apiUrl, startMetaServer, workerUrl } from './support.ts';
import type { MetaServer } from './support.ts';

let server: MetaServer;
let url: string;
let api: pg.Pool;
let worker: pg.Pool;

const asAdmin = (text: string, values: unknown[] = []) =>
  withClient(url, (admin) => admin.query(text, values));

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

describe('Idempotency-Key (LLD 6 §1, ADR-026)', () => {
  it('claims a key once, then says what the first request answered', async () => {
    const caller = randomUUID();
    expect(await claimKey(api, caller, 'k1', 'POST /a')).toEqual({ kind: 'go' });
    expect(await claimKey(api, caller, 'k1', 'POST /a')).toEqual({ kind: 'busy' });
    expect(await claimKey(api, caller, 'k1', 'POST /b')).toEqual({ kind: 'other_request' });
    await keepAnswer(api, caller, 'k1', 202, { id: 'x' });
    expect(await claimKey(api, caller, 'k1', 'POST /a')).toEqual({
      kind: 'replay',
      status: 202,
      answer: { id: 'x' },
    });
    // Another caller has keys of their own.
    expect(await claimKey(api, randomUUID(), 'k1', 'POST /a')).toEqual({ kind: 'go' });
  });

  it('frees the key of a request that failed, and of one that crashed long ago', async () => {
    const caller = randomUUID();
    await claimKey(api, caller, 'k2', 'POST /a');
    await releaseKey(api, caller, 'k2');
    expect(await claimKey(api, caller, 'k2', 'POST /a')).toEqual({ kind: 'go' });

    await asAdmin(
      `UPDATE idempotency_keys SET created_at = now() - interval '3 minutes'
       WHERE caller = $1 AND key = 'k2'`,
      [caller],
    );
    expect(await claimKey(api, caller, 'k2', 'POST /a')).toEqual({ kind: 'go' });
    // A finished one is never taken over, however old.
    await keepAnswer(api, caller, 'k2', 201, null);
    await asAdmin(
      `UPDATE idempotency_keys SET created_at = now() - interval '3 hours'
       WHERE caller = $1 AND key = 'k2'`,
      [caller],
    );
    expect(await claimKey(api, caller, 'k2', 'POST /a')).toMatchObject({ kind: 'replay' });
  });

  it('is forgotten by tidying after 24 hours', async () => {
    const caller = randomUUID();
    await claimKey(api, caller, 'old', 'POST /a');
    await claimKey(api, caller, 'new', 'POST /a');
    await asAdmin(
      `UPDATE idempotency_keys SET created_at = now() - interval '25 hours'
       WHERE caller = $1 AND key = 'old'`,
      [caller],
    );
    expect(await forgetOldKeys(worker)).toBe(1);
    const { rows } = await asAdmin('SELECT key FROM idempotency_keys WHERE caller = $1', [caller]);
    expect(rows).toEqual([{ key: 'new' }]);
  });
});
