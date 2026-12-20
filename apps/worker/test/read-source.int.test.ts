import { requestSourceRead } from '@decoyline/db';
import { searchDatabase, searchText, urlFor, withClient } from '@decoyline/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { Harness } from './support.ts';

let at: Harness;
beforeAll(async () => {
  at = await Harness.open();
});
afterAll(() => at.close());
beforeEach(() => {
  at.log = [];
});
afterEach(() => at.stop());

describe('reading a source as a job (M2)', () => {
  it('stores what it found, all of it waiting for review, and no original', async () => {
    await at.start();
    const id = await at.addSource('shop', at.source.readerUrl);
    const first = await at.read(id);
    expect(first).toMatchObject({ error: null, version: 18 });
    const again = await at.read(id);
    await at.stop();
    expect(again.key).toEqual(first.key);

    const { rows } = await at.pool.query<{ state: string; count: number }>(
      `SELECT r.state, count(*)::integer AS count FROM column_rules r
       JOIN source_columns c ON c.id = r.column_id JOIN source_tables t ON t.id = c.table_id
       WHERE t.source_id = $1 GROUP BY r.state`,
      [id],
    );
    expect(rows).toEqual([{ state: 'needs_review', count: expect.any(Number) as number }]);
    expect(rows[0]?.count).toBeGreaterThan(100);

    expect(at.log.join('')).toContain('read the source');
    expect(searchText(at.log.join(''), 'log of the worker')).toEqual([]);
    expect(searchText(await at.meta.logs(), 'log of our database')).toEqual([]);
    expect(await withClient(at.meta.adminUrl, (admin) => searchDatabase(admin))).toEqual([]);
  });

  it('refuses an account that can write, and says how to fix it (FR-SRC-02)', async () => {
    await at.start();
    const { error } = await at.read(await at.addSource('writer', at.source.adminUrl));
    await at.stop();
    expect(error).toMatchObject({ code: 'can_write' });
    expect(error?.problems.some(({ fix }) => fix?.startsWith('ALTER ROLE'))).toBe(true);
  });

  it('never sends a password to another address (ADR-018)', async () => {
    await at.start();
    const { error } = await at.read(
      await at.addSource('moved', at.source.readerUrl, { host: 'attacker.example.com' }),
    );
    await at.stop();
    expect(error).toMatchObject({
      code: 'secret_refused',
      message: 'the address changed after the password was typed: type it again.',
    });
  });

  it('says when a source can’t be reached, without the password', async () => {
    await at.start();
    const closed = urlFor(at.source.readerUrl, {}).replace(/:\d+\//, ':1/');
    const { error } = await at.read(await at.addSource('closed', closed));
    await at.stop();
    expect(error).toMatchObject({ code: 'unreachable' });
    expect(at.log.join('') + JSON.stringify(error)).not.toContain('reader_test');
  });

  it('reads again after the worker was stopped in the middle', async () => {
    const id = await at.addSource('interrupted', at.source.readerUrl);
    await withClient(at.source.adminUrl, async (admin) => {
      await admin.query('BEGIN; LOCK TABLE crm.customers');
      await at.start({ stopWithinMs: 100 });
      await requestSourceRead(at.api, id);
      await vi.waitFor(
        async () => {
          // On its own connection: a transaction sees one unchanging list of sessions.
          const { rows } = await withClient(at.source.adminUrl, (other) =>
            other.query(
              "SELECT FROM pg_stat_activity WHERE application_name = 'decoyline' AND wait_event_type = 'Lock'",
            ),
          );
          expect(rows).toHaveLength(1);
        },
        { timeout: 10_000 },
      );
      await at.stop();
      await admin.query('ROLLBACK');
    });
    const { rows } = await at.pool.query(
      "SELECT last_error FROM graphile_worker.jobs WHERE task_identifier = 'read_source'",
    );
    expect(rows).toEqual([{ last_error: 'stopped before the source was read' }]);

    await at.start();
    await vi.waitFor(
      async () => {
        const result = await at.pool.query('SELECT server_version FROM sources WHERE id = $1', [
          id,
        ]);
        expect(result.rows).toEqual([{ server_version: 18 }]);
      },
      { timeout: 30_000, interval: 200 },
    );
    await at.stop();
  });
});
