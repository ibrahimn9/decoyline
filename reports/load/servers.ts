// The servers of the load report. Their data is on the disk, in Docker volumes of our own, so that
// a large source is made once and measured many times.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { startPostgres, urlFor, withClient } from '@decoyline/testing';
import type { SampleSource, TestCopies } from '@decoyline/testing';

import { buildReferenceSource } from './reference-source.ts';

const run = promisify(execFile);
const READER = { name: 'decoyline_reader', password: 'reader_test' };
const COPIES_SETUP = new URL('../../infra/compose/copies-init/10-lock-down.sh', import.meta.url)
  .pathname;

/** Each server may use this much of the laptop's 14 GB. */
const MEMORY = 3;
const COMMON = { shared_buffers: '1GB', max_wal_size: '4GB' };

/** Starts the source, and makes it first if this size was never made. */
export async function startReferenceSource(
  customers: number,
  say: (line: string) => void,
): Promise<SampleSource> {
  const server = await startPostgres({
    database: 'shop',
    volume: `decoyline-load-source-${customers}`,
    memory: MEMORY,
    settings: {
      ...COMMON,
      // It is made once and only read, so it needs no transaction log worth speaking of.
      wal_level: 'minimal',
      max_wal_senders: '0',
      // For the report: every query that reached it, with its times.
      shared_preload_libraries: 'pg_stat_statements',
      'pg_stat_statements.track_utility': 'on',
      max_connections: '40',
    },
  });
  const isMade = await withClient(server.adminUrl, async (client) => {
    const { rowCount } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
      READER.name,
    ]);
    return rowCount === 1;
  });
  if (!isMade) {
    const { rows } = await withClient(server.adminUrl, (client) =>
      client.query("SELECT 1 FROM pg_namespace WHERE nspname = 'shop'"),
    );
    if (rows.length > 0) throw new Error('this source was only half made: remove its volume');
    await buildReferenceSource(server.adminUrl, customers, READER, say);
    // Otherwise the disk is still busy with it when the measuring starts.
    await withClient(server.adminUrl, (client) => client.query('CHECKPOINT'));
    await run('sync');
  }
  // Beside the shop, so that Decoyline doesn't see it.
  await withClient(urlFor(server.adminUrl, { database: 'postgres' }), (client) =>
    client.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements'),
  );
  const readerUrl = urlFor(server.adminUrl, { user: READER.name, password: READER.password });
  return { ...server, readerUrl };
}

const COPIES_VOLUME = 'decoyline-load-copies';

/** An empty copies server that writes to the disk as a real one does. */
export async function startLoadCopies(): Promise<TestCopies> {
  await removeVolume(COPIES_VOLUME);
  const server = await startPostgres({
    volume: COPIES_VOLUME,
    memory: MEMORY,
    settings: {
      ...COMMON,
      fsync: 'on',
      synchronous_commit: 'on',
      maintenance_work_mem: '256MB',
    },
    environment: { COPIES_WORKER_PASSWORD: 'copies_test' },
    initScripts: [COPIES_SETUP],
  });
  return {
    ...server,
    workerUrl: urlFor(server.adminUrl, { user: 'decoyline_copies', password: 'copies_test' }),
    stop: async () => {
      await server.stop();
      await removeVolume(COPIES_VOLUME);
    },
  };
}

export async function removeVolume(name: string): Promise<void> {
  await run('docker', ['volume', 'rm', '--force', name]);
}
