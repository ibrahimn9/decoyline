import {
  addLink,
  connectPool,
  decideColumns,
  migrate,
  requestSourceRead,
  saveSlice,
} from '@decoyline/db';
import type { Pool } from '@decoyline/db';
import { discover } from '@decoyline/engine/discover';
import type { ColumnRule } from '@decoyline/engine/mask';
import { columnId } from '@decoyline/engine/plan';
import { withSource } from '@decoyline/engine/structure';
import { addressOf } from '@decoyline/engine/test/address';
import { MASK_KEY, maskEverything } from '@decoyline/engine/test/masks';
import { createLogger, Registry, sealPassword, sealRowKeys } from '@decoyline/runtime';
import type { SealedAddress } from '@decoyline/runtime';
import { createSealKeys } from '@decoyline/runtime/secrets';
import type { SealKeys } from '@decoyline/runtime/secrets';
import {
  PG_TOOLS,
  startCopiesServer,
  startPostgres,
  startSampleSource,
  urlFor,
  withClient,
} from '@decoyline/testing';
import type { PostgresMajor, SampleSource, TestCopies, TestPostgres } from '@decoyline/testing';
import { vi } from 'vitest';

import { WorkerMetrics } from '../src/metrics.ts';
import { Room } from '../src/room.ts';
import { startWorker } from '../src/worker.ts';

const PASSWORDS = { api: 'api_test', worker: 'worker_test' };

export interface Reading {
  error: { code: string; message: string; problems: { fix: string | null }[] } | null;
  version: number | null;
  key: Buffer | null;
}

/** The sample source, our own database, the copies server, and a worker that can be started and stopped. */
export class Harness {
  readonly source: SampleSource;
  readonly meta: TestPostgres;
  readonly copies: TestCopies;
  /** Set by a test that fills the disk. */
  diskBytes = 100_000_000_000;
  readonly keys: SealKeys;
  readonly api: Pool;
  readonly pool: Pool;
  log: string[] = [];
  /** Of the worker that was started last. */
  registry = new Registry();
  #runner: Awaited<ReturnType<typeof startWorker>> | undefined;

  private constructor(
    source: SampleSource,
    meta: TestPostgres,
    copies: TestCopies,
    keys: SealKeys,
  ) {
    this.source = source;
    this.meta = meta;
    this.copies = copies;
    this.keys = keys;
    const connect = (user: 'api' | 'worker') =>
      connectPool(urlFor(meta.adminUrl, { user: `decoyline_${user}`, password: PASSWORDS[user] }), {
        max: 6,
        onIdleError: () => undefined,
      });
    this.api = connect('api');
    this.pool = connect('worker');
  }

  static async open(major?: PostgresMajor, copiesServer: { disk?: string } = {}): Promise<Harness> {
    const [source, meta, copies, keys] = await Promise.all([
      startSampleSource(major),
      startPostgres({ database: 'decoyline' }),
      startCopiesServer(major, copiesServer),
      createSealKeys(),
    ]);
    await migrate({ url: meta.adminUrl, passwords: PASSWORDS });
    return new Harness(source, meta, copies, keys);
  }

  async close(): Promise<void> {
    await Promise.all([this.api.end(), this.pool.end()]);
    await Promise.all([this.source.stop(), this.meta.stop(), this.copies.stop()]);
  }

  async start(options: Partial<Parameters<typeof startWorker>[1]> = {}): Promise<void> {
    this.#runner = await this.startAnother(options);
  }

  /** It waits until the first one has stopped. Whoever calls this stops it. */
  async startAnother(options: Partial<Parameters<typeof startWorker>[1]> = {}) {
    const logger = createLogger({
      service: 'worker',
      level: 'debug',
      destination: { write: (line: string) => void this.log.push(line) },
    });
    this.registry = new Registry();
    return startWorker(
      {
        pool: this.pool,
        keys: this.keys,
        logger,
        now: () => new Date('2026-12-20T10:00:00Z'),
        copiesUrl: this.copies.workerUrl,
        room: new Room(this.diskBytes),
        metrics: new WorkerMetrics(this.registry),
        toolsDirectory: PG_TOOLS,
      },
      { onLost: () => undefined, ...options },
    );
  }

  /** The private key as `pnpm keys:create` writes it, for a worker in its own process. */
  get sealKeyFile(): string {
    return `${Buffer.from(this.keys.privateKey).toString('base64')}\n`;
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

  async addPerson(name = 'Ada Example'): Promise<string> {
    return withClient(this.meta.adminUrl, async (admin) => {
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO people (email, name) VALUES ($1, $2) RETURNING id`,
        [`${name.replaceAll(' ', '.').toLowerCase()}@example.com`, name],
      );
      return rows[0]?.id ?? '';
    });
  }

  /**
   * A source that is ready for a refresh: read, every column masked that can be, and 10 % of the
   * customers chosen, with the canary customer.
   */
  async addReadySource(name: string, personId: string): Promise<string> {
    const sourceId = await this.addSource(name);
    const reading = await this.read(sourceId);
    if (reading.error) throw new Error(reading.error.message);
    const { tables, links } = await withSource(addressOf(this.source.readerUrl), (session) =>
      discover(session, { fingerprintKey: MASK_KEY, today: '2026-12-20' }),
    );
    const files = {
      child: { schema: 'crm', name: 'attachments' },
      parent: { schema: 'crm', name: 'customers' },
      childColumns: ['subject_id'],
      parentColumns: ['id'],
    };
    await this.decide({ sourceId, personId }, maskEverything({ tables, links: [...links, files] }));
    const { rows } = await this.api.query<{ id: string; name: string }>(
      'SELECT id, table_name AS name FROM source_tables WHERE source_id = $1',
      [sourceId],
    );
    const table = (wanted: string) => rows.find((one) => one.name === wanted)?.id ?? '';
    const customers = table('customers');
    const place = { sourceId, tableId: customers };
    await saveSlice(
      this.api,
      { sourceId, personId },
      {
        rootTableId: customers,
        share: 10,
        rowLimit: 1_000_000,
        alwaysInclude: {
          sealed: await sealRowKeys(this.keys.publicKey, [['873645129']], place),
          count: 1,
          width: 1,
        },
      },
    );
    await addLink(
      this.api,
      { sourceId, personId },
      {
        childTableId: table('attachments'),
        childColumns: ['subject_id'],
        parentTableId: customers,
        parentColumns: ['id'],
        onlyWhen: { column: 'subject_type', equals: 'Customer' },
      },
    );
    return sourceId;
  }

  /** Decides about the columns in `rules`, by `columnId`. */
  async decide(
    by: { sourceId: string; personId: string },
    rules: ReadonlyMap<string, ColumnRule>,
  ): Promise<void> {
    const { rows } = await this.api.query<Record<'id' | 'schema' | 'table' | 'name', string>>(
      `SELECT c.id, t.schema_name AS schema, t.table_name AS "table", c.column_name AS name
       FROM source_columns c JOIN source_tables t ON t.id = c.table_id WHERE t.source_id = $1`,
      [by.sourceId],
    );
    await decideColumns(
      this.api,
      by,
      rows.flatMap(({ id, schema, table, name }) => {
        const rule = rules.get(columnId(schema, table, name));
        if (!rule) return [];
        const { forType, state, maskKind, options } = rule;
        // Without a reason, so that the leak check looks for patterns everywhere it can.
        const reason = state === 'kept' ? 'it joins tables' : null;
        return { columnId: id, forType, state, maskKind, options, reason };
      }),
    );
  }
}
