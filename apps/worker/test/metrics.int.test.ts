import { connectPool, requestRefresh } from '@decoyline/db';
import { createLogger } from '@decoyline/runtime';
import { withClient } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { watchState } from '../src/metrics.ts';
import { Harness } from './support.ts';

const NOWHERE = 'postgres://nobody:x@127.0.0.1:1/none';

describe('metrics (NFR-OPS-02)', () => {
  let at: Harness;
  let ready: string;
  let unread: string;
  let look: () => Promise<void>;
  const log: string[] = [];
  const logger = createLogger({
    service: 'worker',
    destination: { write: (line: string) => void log.push(line) },
  });
  const text = async () => {
    await look();
    return at.registry.metrics();
  };
  /** The number of one series, or undefined if there is none. */
  const valueOf = (all: string, series: string): number | undefined => {
    const line = all.split('\n').find((one) => one.startsWith(`${series} `));
    return line === undefined ? undefined : Number(line.slice(series.length + 1));
  };

  beforeAll(async () => {
    at = await Harness.open();
    const personId = await at.addPerson();
    await at.start();
    ready = await at.addReadySource('shop of Marta', personId);
    unread = await at.addSource('nothing decided');
    await at.read(unread);
    look = watchState(at.registry, {
      pool: at.pool,
      copiesUrl: at.copies.workerUrl,
      diskBytes: 100_000_000_000,
      logger,
    });
    const id = await requestRefresh(at.api, { sourceId: ready, personId });
    await vi.waitFor(
      async () => {
        const { rows } = await at.api.query(
          "SELECT FROM refreshes WHERE id = $1 AND state = 'released'",
          [id],
        );
        if (rows.length === 0) throw new Error('not released yet');
      },
      { timeout: 60_000, interval: 100 },
    );
  });
  afterAll(async () => {
    await at.stop();
    await at.close();
  });

  it('say how the refresh went and what each source waits for', async () => {
    const all = await text();
    expect(valueOf(all, 'decoyline_refresh_step_seconds_count{step="check"}')).toBe(1);
    expect(valueOf(all, 'decoyline_source_connected_seconds_count')).toBe(1);
    expect(valueOf(all, 'decoyline_rows_copied_total')).toBeGreaterThan(100);
    expect(valueOf(all, `decoyline_refreshes_total{source="${ready}",result="released"}`)).toBe(1);
    expect(valueOf(all, `decoyline_leak_checks_total{source="${ready}",result="passed"}`)).toBe(1);
    expect(valueOf(all, `decoyline_leak_checks_total{source="${ready}",result="failed"}`)).toBe(0);
    const released = valueOf(all, `decoyline_last_release_timestamp_seconds{source="${ready}"}`);
    expect(Math.abs((released ?? 0) - Date.now() / 1000)).toBeLessThan(120);
    expect(
      valueOf(all, `decoyline_waiting_decisions{source="${unread}",kind="column"}`),
    ).toBeGreaterThan(100);
    expect(
      valueOf(all, `decoyline_waiting_decisions{source="${unread}",kind="definition"}`),
    ).toBeGreaterThan(20);
    // Never released is not the same as released in 1970.
    expect(all).not.toContain(`decoyline_last_release_timestamp_seconds{source="${unread}"}`);
    expect(valueOf(all, 'decoyline_copies_disk_used_bytes')).toBeGreaterThan(1_000_000);
    expect(valueOf(all, 'decoyline_copies_disk_size_bytes')).toBe(100_000_000_000);
  });

  it('hold no name: not of a source, a table, a column, a person or a copy', async () => {
    const all = await text();
    const labels = new Set([...all.matchAll(/[{,](\w+)="([^"]*)"/g)].map(([, name]) => name));
    expect([...labels].sort()).toEqual(['kind', 'le', 'part', 'result', 'source', 'state', 'step']);
    for (const name of ['Marta', 'customers', 'crm', 'Ada', 'dl_']) {
      expect(all).not.toContain(name);
    }
  });

  it('forget a source that is being removed', async () => {
    const other = await at.addSource('soon gone');
    expect(await text()).toContain(other);
    await withClient(at.meta.adminUrl, (admin) =>
      admin.query('UPDATE sources SET removing_at = now() WHERE id = $1', [other]),
    );
    expect(await text()).not.toContain(other);
  });

  it('leave out what can’t be read, and say so', async () => {
    const pool = connectPool(NOWHERE, { max: 1, onIdleError: () => undefined });
    try {
      expect(valueOf(await text(), 'decoyline_watch_ok{part="copies_server"}')).toBe(1);
      const { registry } = at;
      registry.clear();
      const blind = watchState(registry, { pool, copiesUrl: NOWHERE, diskBytes: 5, logger });
      log.length = 0;
      await blind();
      await blind();
      const all = await registry.metrics();
      expect(valueOf(all, 'decoyline_watch_ok{part="copies_server"}')).toBe(0);
      expect(valueOf(all, 'decoyline_watch_ok{part="database"}')).toBe(0);
      expect(valueOf(all, 'decoyline_copies_disk_used_bytes')).toBeUndefined();
      expect(valueOf(all, 'decoyline_copies_disk_size_bytes')).toBe(5);
      // Once for each part, not at every visit.
      expect(log).toHaveLength(2);
    } finally {
      await pool.end();
    }
  });
});
