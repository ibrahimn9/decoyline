import { connectPool, migrate, requestSourceRead } from '@decoyline/db';
import type { Pool } from '@decoyline/db';
import { createLogger, sealPassword } from '@decoyline/runtime';
import type { SealedAddress } from '@decoyline/runtime';
import { createSealKeys } from '@decoyline/runtime/secrets';
import type { SealKeys } from '@decoyline/runtime/secrets';
import { startPostgres, startSampleSource, urlFor } from '@decoyline/testing';
import type { SampleSource, TestPostgres } from '@decoyline/testing';
import { vi } from 'vitest';

import { startWorker } from '../src/worker.ts';

const PASSWORDS = { api: 'api_test', worker: 'worker_test' };

export interface Reading {
  error: { code: string; message: string; problems: { fix: string | null }[] } | null;
  version: number | null;
  key: Buffer | null;
}

/** The sample source, our own database, and a worker that can be started and stopped. */
export class Harness {
  readonly source: SampleSource;
  readonly meta: TestPostgres;
  readonly keys: SealKeys;
  readonly api: Pool;
  readonly pool: Pool;
  log: string[] = [];
  #runner: Awaited<ReturnType<typeof startWorker>> | undefined;

  private constructor(source: SampleSource, meta: TestPostgres, keys: SealKeys) {
    this.source = source;
    this.meta = meta;
    this.keys = keys;
    const connect = (user: 'api' | 'worker') =>
      connectPool(urlFor(meta.adminUrl, { user: `decoyline_${user}`, password: PASSWORDS[user] }), {
        max: 6,
        onIdleError: () => undefined,
      });
    this.api = connect('api');
    this.pool = connect('worker');
  }

  static async open(): Promise<Harness> {
    const [source, meta, keys] = await Promise.all([
      startSampleSource(),
      startPostgres({ database: 'decoyline' }),
      createSealKeys(),
    ]);
    await migrate({ url: meta.adminUrl, passwords: PASSWORDS });
    return new Harness(source, meta, keys);
  }

  async close(): Promise<void> {
    await Promise.all([this.api.end(), this.pool.end()]);
    await Promise.all([this.source.stop(), this.meta.stop()]);
  }

  async start(options?: Parameters<typeof startWorker>[1]): Promise<void> {
    const logger = createLogger({
      service: 'worker',
      level: 'debug',
      destination: { write: (line: string) => void this.log.push(line) },
    });
    this.#runner = await startWorker(
      { pool: this.pool, keys: this.keys, logger, now: () => new Date('2026-12-20T10:00:00Z') },
      options,
    );
  }

  /** Also after a failed test: a running worker would keep the pool open forever. */
  async stop(): Promise<void> {
    const running = this.#runner;
    this.#runner = undefined;
    await running?.stop();
  }

  /** Adds a source as the API will: it seals the password and can't open it again. */
  async addSource(
    name: string,
    url = this.source.readerUrl,
    change: Partial<SealedAddress> = {},
  ): Promise<string> {
    const { hostname, port, pathname, username, password } = new URL(url);
    const address: SealedAddress = {
      host: hostname,
      port: Number(port),
      database: pathname.slice(1),
      username,
      tlsMode: 'disable',
      tlsAuthority: null,
    };
    const sealed = await sealPassword(this.keys.publicKey, password, address);
    const stored = { ...address, ...change };
    const { rows } = await this.api.query<{ id: string }>(
      `INSERT INTO sources (name, host, port, database, username, tls_mode, sealed_password)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [name, stored.host, stored.port, stored.database, stored.username, stored.tlsMode, sealed],
    );
    return rows[0]?.id ?? '';
  }

  async read(id: string): Promise<Reading> {
    const before = new Date();
    await requestSourceRead(this.api, id);
    return vi.waitFor(
      async () => {
        const { rows } = await this.pool.query<Reading & { at: Date | null }>(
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
}
