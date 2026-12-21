import { connectPool, migrate } from '@decoyline/db';
import type { Pool } from '@decoyline/db';
import { createLogger } from '@decoyline/runtime';
import { startPostgres, urlFor, withClient } from '@decoyline/testing';
import type { Row, TestPostgres } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { scheduler } from '../src/schedules.ts';

const PASSWORDS = { api: 'api_test', worker: 'worker_test' };

describe('schedules (ADR-026)', () => {
  let meta: TestPostgres;
  let pool: Pool;
  const log: string[] = [];
  let clock = new Date('2030-01-07T01:59:30Z');
  const logger = createLogger({
    service: 'worker',
    level: 'info',
    destination: { write: (line: string) => void log.push(line) },
  });

  const admin = <T extends Row>(text: string, values: unknown[] = []) =>
    withClient(meta.adminUrl, async (client) => (await client.query<T>(text, values)).rows);
  /** Rows only: no worker runs, so a refresh stays queued. */
  const addSource = async (name: string, schedule: string | null) => {
    const [source] = await admin<{ id: string }>(
      `INSERT INTO sources (name, host, port, database, username, sealed_password, schedule)
       VALUES ($1, 'db.test', 5432, 'shop', 'reader', '\\x00', $2) RETURNING id`,
      [name, schedule],
    );
    const id = source?.id ?? '';
    const [table] = await admin<{ id: string }>(
      `INSERT INTO source_tables (source_id, schema_name, table_name, key_columns)
       VALUES ($1, 'public', 'customers', '{id}') RETURNING id`,
      [id],
    );
    await admin('INSERT INTO slice_rules (source_id, root_table_id, share) VALUES ($1, $2, 5)', [
      id,
      table?.id,
    ]);
    return id;
  };
  const refreshesOf = (sourceId: string) =>
    admin<{ state: string; started_by: string | null; token_id: string | null }>(
      'SELECT state, started_by, token_id FROM refreshes WHERE source_id = $1 ORDER BY id',
      [sourceId],
    );
  const at = (text: string) => {
    clock = new Date(text);
  };

  beforeAll(async () => {
    meta = await startPostgres({ database: 'decoyline' });
    await migrate({ url: meta.adminUrl, passwords: PASSWORDS });
    pool = connectPool(
      urlFor(meta.adminUrl, { user: 'decoyline_worker', password: PASSWORDS.worker }),
      {
        max: 2,
        onIdleError: () => undefined,
      },
    );
  }, 120_000);

  afterAll(async () => {
    await pool.end();
    await meta.stop();
  });

  it('starts a refresh as nobody at its time, once, and waits while one runs', async () => {
    const nightly = await addSource('nightly', '0 2 * * *');
    const removed = await addSource('removed', '0 2 * * *');
    await admin('UPDATE sources SET removing_at = now() WHERE id = $1', [removed]);
    const noSlice = await addSource('no slice', '0 2 * * *');
    await admin('DELETE FROM slice_rules WHERE source_id = $1', [noSlice]);
    const manual = await addSource('manual', null);
    const odd = await addSource('odd', null);
    await admin(`UPDATE sources SET schedule = 'every night' WHERE id = $1`, [odd]);

    at('2030-01-07T01:59:30Z');
    const look = scheduler({ pool, logger, now: () => clock });
    await look();
    expect(await refreshesOf(nightly)).toEqual([]);

    at('2030-01-07T02:00:10Z');
    await look();
    expect(await refreshesOf(nightly)).toEqual([
      { state: 'queued', started_by: null, token_id: null },
    ]);
    at('2030-01-07T02:00:50Z');
    await look();
    expect(await refreshesOf(nightly)).toHaveLength(1);

    // The next night, the first refresh still waits: the schedule waits for its next time.
    at('2030-01-08T02:00:05Z');
    await look();
    expect(await refreshesOf(nightly)).toHaveLength(1);

    for (const sourceId of [removed, noSlice, manual, odd]) {
      expect(await refreshesOf(sourceId)).toEqual([]);
    }
    const lines = log.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.filter(({ msg }) => msg === 'the schedule started a refresh')).toHaveLength(1);
    const refused = lines
      .filter(({ msg }) => msg === 'the schedule could not start a refresh')
      .map(({ source_id, code }) => `${String(source_id)} ${String(code)}`);
    // Each night it was due: two for the source without a slice.
    expect(refused.sort()).toEqual(
      [`${nightly} refresh_running`, `${noSlice} no_slice`, `${noSlice} no_slice`].sort(),
    );
    const unreadable = lines.filter(({ msg }) => msg === 'a schedule can’t be read');
    expect(unreadable.map(({ source_id }) => source_id)).toEqual([odd]);
  });

  it('starts nothing for a time from before it began', async () => {
    const early = await addSource('early', '30 3 * * *');
    at('2030-01-07T03:31:00Z');
    const look = scheduler({ pool, logger, now: () => clock });
    await look();
    expect(await refreshesOf(early)).toEqual([]);
  });
});
