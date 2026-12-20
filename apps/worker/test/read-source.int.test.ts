import { connectPool, migrate, requestSourceRead } from '@decoyline/db';
import type { Pool } from '@decoyline/db';
import { createLogger, sealPassword } from '@decoyline/runtime';
import type { SealedAddress } from '@decoyline/runtime';
import { createSealKeys } from '@decoyline/runtime/secrets';
import type { SealKeys } from '@decoyline/runtime/secrets';
import {
  searchDatabase,
  searchText,
  startPostgres,
  startSampleSource,
  urlFor,
  withClient,
} from '@decoyline/testing';
import type { SampleSource, TestPostgres } from '@decoyline/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { startWorker } from '../src/worker.ts';

const PASSWORDS = { api: 'api_test', worker: 'worker_test' };

let source: SampleSource;
let meta: TestPostgres;
let api: Pool;
let pool: Pool;
let keys: SealKeys;
let log: string[];
let runner: Awaited<ReturnType<typeof startWorker>> | undefined;

beforeAll(async () => {
  [source, meta, keys] = await Promise.all([
    startSampleSource(),
    startPostgres({ database: 'decoyline' }),
    createSealKeys(),
  ]);
  await migrate({ url: meta.adminUrl, passwords: PASSWORDS });
  const connect = (user: 'api' | 'worker') =>
    connectPool(urlFor(meta.adminUrl, { user: `decoyline_${user}`, password: PASSWORDS[user] }), {
      max: 6,
      onIdleError: () => undefined,
    });
  api = connect('api');
  pool = connect('worker');
});
afterAll(async () => {
  await Promise.all([api.end(), pool.end()]);
  await Promise.all([source.stop(), meta.stop()]);
});
beforeEach(() => {
  log = [];
});

/** Also after a failed test: a running worker would keep the pool open forever. */
async function stop() {
  const running = runner;
  runner = undefined;
  await running?.stop();
}
afterEach(stop);

async function start(options?: Parameters<typeof startWorker>[1]) {
  const logger = createLogger({
    service: 'worker',
    level: 'debug',
    destination: { write: (line: string) => void log.push(line) },
  });
  runner = await startWorker(
    { pool, keys, logger, now: () => new Date('2026-12-20T10:00:00Z') },
    options,
  );
}

/** Adds a source as the API will: it seals the password and can't open it again. */
async function addSource(name: string, url: string, change: Partial<SealedAddress> = {}) {
  const { hostname, port, pathname, username, password } = new URL(url);
  const address: SealedAddress = {
    host: hostname,
    port: Number(port),
    database: pathname.slice(1),
    username,
    tlsMode: 'disable',
    tlsAuthority: null,
  };
  const sealed = await sealPassword(keys.publicKey, password, address);
  const stored = { ...address, ...change };
  const { rows } = await api.query<{ id: string }>(
    `INSERT INTO sources (name, host, port, database, username, tls_mode, sealed_password)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [name, stored.host, stored.port, stored.database, stored.username, stored.tlsMode, sealed],
  );
  return rows[0]?.id ?? '';
}

interface Result {
  error: { code: string; message: string; problems: { fix: string | null }[] } | null;
  version: number | null;
  key: Buffer | null;
}
async function read(id: string): Promise<Result> {
  const before = new Date();
  await requestSourceRead(api, id);
  return vi.waitFor(
    async () => {
      const { rows } = await pool.query<Result & { at: Date | null }>(
        `SELECT read_error AS error, server_version AS version, sealed_mask_key AS key,
                checked_at AS at FROM sources WHERE id = $1`,
        [id],
      );
      const row = rows[0];
      if (!row?.at || row.at < before) throw new Error('not read yet');
      return row;
    },
    { timeout: 30_000, interval: 100 },
  );
}

describe('reading a source as a job (M2)', () => {
  it('stores what it found, all of it waiting for review, and no original', async () => {
    await start();
    const id = await addSource('shop', source.readerUrl);
    const first = await read(id);
    expect(first).toMatchObject({ error: null, version: 18 });
    const again = await read(id);
    await stop();
    expect(again.key).toEqual(first.key);

    const { rows } = await pool.query<{ state: string; count: number }>(
      `SELECT r.state, count(*)::integer AS count FROM column_rules r
       JOIN source_columns c ON c.id = r.column_id JOIN source_tables t ON t.id = c.table_id
       WHERE t.source_id = $1 GROUP BY r.state`,
      [id],
    );
    expect(rows).toEqual([{ state: 'needs_review', count: expect.any(Number) as number }]);
    expect(rows[0]?.count).toBeGreaterThan(100);

    expect(log.join('')).toContain('read the source');
    expect(searchText(log.join(''), 'log of the worker')).toEqual([]);
    expect(searchText(await meta.logs(), 'log of our database')).toEqual([]);
    expect(await withClient(meta.adminUrl, (admin) => searchDatabase(admin))).toEqual([]);
  });

  it('refuses an account that can write, and says how to fix it (FR-SRC-02)', async () => {
    await start();
    const { error } = await read(await addSource('writer', source.adminUrl));
    await stop();
    expect(error).toMatchObject({ code: 'can_write' });
    expect(error?.problems.some(({ fix }) => fix?.startsWith('ALTER ROLE'))).toBe(true);
  });

  it('never sends a password to another address (ADR-018)', async () => {
    await start();
    const { error } = await read(
      await addSource('moved', source.readerUrl, { host: 'attacker.example.com' }),
    );
    await stop();
    expect(error).toMatchObject({
      code: 'secret_refused',
      message: 'the address changed after the password was typed: type it again.',
    });
  });

  it('says when a source can’t be reached, without the password', async () => {
    await start();
    const closed = urlFor(source.readerUrl, {}).replace(/:\d+\//, ':1/');
    const { error } = await read(await addSource('closed', closed));
    await stop();
    expect(error).toMatchObject({ code: 'unreachable' });
    expect(log.join('') + JSON.stringify(error)).not.toContain('reader_test');
  });

  it('reads again after the worker was stopped in the middle', async () => {
    const id = await addSource('interrupted', source.readerUrl);
    await withClient(source.adminUrl, async (admin) => {
      await admin.query('BEGIN; LOCK TABLE crm.customers');
      await start({ stopWithinMs: 100 });
      await requestSourceRead(api, id);
      await vi.waitFor(
        async () => {
          // On its own connection: a transaction sees one unchanging list of sessions.
          const { rows } = await withClient(source.adminUrl, (other) =>
            other.query(
              "SELECT FROM pg_stat_activity WHERE application_name = 'decoyline' AND wait_event_type = 'Lock'",
            ),
          );
          expect(rows).toHaveLength(1);
        },
        { timeout: 10_000 },
      );
      await stop();
      await admin.query('ROLLBACK');
    });
    const { rows } = await pool.query(
      "SELECT last_error FROM graphile_worker.jobs WHERE task_identifier = 'read_source'",
    );
    expect(rows).toEqual([{ last_error: 'stopped before the source was read' }]);

    await start();
    await vi.waitFor(
      async () => {
        const result = await pool.query('SELECT server_version FROM sources WHERE id = $1', [id]);
        expect(result.rows).toEqual([{ server_version: 18 }]);
      },
      { timeout: 30_000, interval: 200 },
    );
    await stop();
  });
});
