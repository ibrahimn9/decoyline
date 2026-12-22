import { setTimeout as sleep } from 'node:timers/promises';

import { cancelRefresh, requestRefresh } from '@decoyline/db';
import type { LeakReport } from '@decoyline/engine/check';
import { columnId } from '@decoyline/engine/plan';
import { quoteIdent, sql } from '@decoyline/engine/sql';
import { searchDatabase, searchText, urlFor, withClient } from '@decoyline/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { Harness } from './support.ts';
import { WorkerProcess } from './worker-process.ts';

let at: Harness;
let sourceId: string;
let personId: string;
beforeAll(async () => {
  at = await Harness.open();
  // Somebody's export: the email of each customer, in a text that nobody expects it in.
  await withClient(at.source.adminUrl, (admin) =>
    admin.query(`
      CREATE TABLE crm.exports (
        id integer PRIMARY KEY, customer_id bigint NOT NULL REFERENCES crm.customers, line text);
      INSERT INTO crm.exports
        SELECT row_number() OVER (), id, 'sent to ' || email FROM crm.customers;
      GRANT SELECT ON crm.exports TO decoyline_reader`),
  );
  personId = await at.addPerson();
  await at.start();
  sourceId = await at.addReadySource('shop', personId);
  await at.stop();
});
afterAll(() => at.close());
beforeEach(() => {
  at.log = [];
});
afterEach(() => at.stop());

const by = () => ({ sourceId, personId });
const request = () => requestRefresh(at.api, by());

interface Row {
  state: string;
  step: string | null;
  master: string | null;
  version: number;
  size: number | null;
  asOf: Date | null;
  error: string | null;
  errorStep: string | null;
  report: LeakReport | null;
}
const find = async (id: string): Promise<Row> => {
  const { rows } = await at.api.query<Row>(
    `SELECT r.state, r.step, r.master_name AS master, r.rules_version AS version,
            r.size_bytes::float8 AS size, r.data_as_of AS "asOf", r.error_message AS error,
            r.error_step AS "errorStep", c.report
     FROM refreshes r LEFT JOIN checks c ON c.refresh_id = r.id WHERE r.id = $1`,
    [id],
  );
  if (!rows[0]) throw new Error('no such refresh');
  return rows[0];
};
const until = async (id: string, isIt: (row: Row) => boolean, timeout = 60_000): Promise<Row> =>
  vi.waitFor(
    async () => {
      const row = await find(id);
      if (!isIt(row)) throw new Error(`still ${row.state}, ${String(row.step)}`);
      return row;
    },
    { timeout, interval: 50 },
  );
const ENDED = ['released', 'failed', 'cancelled', 'retired'];
const ended = (id: string) => until(id, ({ state }) => ENDED.includes(state));

const onCopies = async (text: string) =>
  withClient(at.copies.adminUrl, async (admin) => {
    return (await admin.query<{ name: string }>(text)).rows.map(({ name }) => name);
  });
/** Databases and accounts of ours on the copies server. */
const present = () =>
  onCopies(`SELECT datname::text AS name FROM pg_database WHERE datname ~ '^dl_'
            UNION ALL SELECT rolname::text FROM pg_roles WHERE rolname ~ '^dl_[bu]_' ORDER BY 1`);
const released = async (): Promise<string[]> => {
  const { rows } = await at.api.query<{ name: string }>(
    "SELECT master_name AS name FROM refreshes WHERE state = 'released' ORDER BY 1",
  );
  return rows.map(({ name }) => name);
};
/** After a moment, the copies server has the released masters and nothing else. */
const onlyReleased = () =>
  vi.waitFor(
    async () => {
      expect(await present()).toEqual(await released());
    },
    {
      timeout: 20_000,
      interval: 200,
    },
  );

const openReport = (id: string) =>
  at.api.query<{ chosen: string; read: string; loaded: string }>(
    `SELECT sum(rows_chosen) AS chosen, sum(rows_read) AS read, sum(rows_loaded) AS loaded
     FROM refresh_tables WHERE refresh_id = $1`,
    [id],
  );

describe('a refresh as a job (LLD 5 §1)', () => {
  it('releases a checked master, and no original is anywhere (NFR-SAF-01)', async () => {
    await at.start();
    const id = await request();
    await expect(request()).rejects.toMatchObject({
      name: 'RequestError',
      code: 'refresh_running',
    });
    const row = await ended(id);
    expect(row).toMatchObject({ state: 'released', step: 'release', version: 1, error: null });
    expect(row.size).toBeGreaterThan(1_000_000);
    expect(row.asOf?.getTime()).toBeGreaterThan(Date.now() - 120_000);
    expect(row.report).toMatchObject({ passed: true, findings: [] });

    const { rows } = await openReport(id);
    expect(Number(rows[0]?.chosen)).toBe(row.report?.rows);
    expect(rows[0]?.loaded).toBe(rows[0]?.chosen);
    expect(rows[0]?.read).toBe(rows[0]?.chosen);
    await onlyReleased();
    const { rows: history } = await at.api.query<{ action: string; person: string | null }>(
      `SELECT action, person_id AS person FROM history WHERE action LIKE 'refresh.%' ORDER BY id`,
    );
    expect(history).toEqual([
      { action: 'refresh.requested', person: personId },
      { action: 'refresh.released', person: null },
    ]);

    await at.stop();
    expect(at.log.join('')).toContain('released a new master');
    expect(searchText(at.log.join(''), 'log of the worker')).toEqual([]);
    expect(searchText(await at.meta.logs(), 'log of our database')).toEqual([]);
    expect(searchText(await at.copies.logs(), 'log of the copies server')).toEqual([]);
    expect(await withClient(at.meta.adminUrl, (admin) => searchDatabase(admin))).toEqual([]);
  });

  it('keeps the last two masters, and a version for each change of the rules (BR-16, BR-41)', async () => {
    await at.start();
    const same = await ended(await request());
    expect(same).toMatchObject({ state: 'released', version: 1 });

    const line = columnId('crm', 'exports', 'line');
    await at.decide(
      by(),
      new Map([[line, { state: 'left_out', maskKind: null, options: {}, forType: 'text' }]]),
    );
    const changed = await ended(await request());
    expect(changed).toMatchObject({ state: 'released', version: 2 });
    expect(changed.report?.columns.leftOut).toBe((same.report?.columns.leftOut ?? 0) + 1);
    expect(await released()).toEqual([same.master, changed.master].sort());
    await onlyReleased();
    await at.decide(
      by(),
      new Map([[line, { state: 'masked', maskKind: 'free_text', options: {}, forType: 'text' }]]),
    );
  });

  it('keeps a master closed if the check finds an original, and deletes it (FR-CHK-05)', async () => {
    const before = await released();
    const line = columnId('crm', 'exports', 'line');
    await at.decide(
      by(),
      new Map([[line, { state: 'kept', maskKind: null, options: {}, forType: 'text' }]]),
    );
    await at.start();
    const row = await ended(await request());
    await at.decide(
      by(),
      new Map([[line, { state: 'masked', maskKind: 'free_text', options: {}, forType: 'text' }]]),
    );
    expect(row).toMatchObject({
      state: 'failed',
      errorStep: 'check',
      error:
        'The leak check found a problem, so nothing was released. Its report names the places.',
    });
    expect(row.report?.findings).toMatchObject([{ kind: 'original', place: 'crm.exports.line' }]);
    expect(await released()).toEqual(before);
    await onlyReleased();
    expect(searchText(JSON.stringify(row), 'what we store')).toEqual([]);
  });

  it('can be cancelled before it starts, and within 10 seconds while it reads (FR-REF-04)', async () => {
    const waiting = await request();
    await cancelRefresh(at.api, by(), waiting);
    expect(await find(waiting)).toMatchObject({ state: 'cancelled', master: null });
    await expect(cancelRefresh(at.api, by(), waiting)).rejects.toMatchObject({
      code: 'not_running',
    });

    await withClient(at.source.adminUrl, async (admin) => {
      // Not in the transaction below, which sees the same list of sessions until it ends.
      const reading = () =>
        withClient(at.source.adminUrl, async (other) => {
          const { rows } = await other.query<{ count: number }>(
            `SELECT count(*)::integer FROM pg_stat_activity WHERE usename = 'decoyline_reader'`,
          );
          return rows[0]?.count;
        });
      await admin.query('BEGIN; LOCK TABLE crm.customers');
      await at.start();
      const id = await request();
      await until(id, ({ step }) => step === 'choose' || step === 'connect');
      await vi.waitFor(
        async () => {
          expect(await reading()).toBeGreaterThan(0);
        },
        {
          timeout: 10_000,
        },
      );
      const asked = performance.now();
      await cancelRefresh(at.api, by(), id);
      await vi.waitFor(
        async () => {
          expect(await reading()).toBe(0);
        },
        { timeout: 20_000 },
      );
      const stopped = performance.now() - asked;
      // Below the 5 seconds after which the source itself would end a wait for a lock.
      expect(stopped).toBeLessThan(4_500);
      expect(await ended(id)).toMatchObject({ state: 'cancelled', error: null });
      await admin.query('ROLLBACK');
    });
    await onlyReleased();
  });

  it('refuses to fill the disk, before it reads the source (FR-CPY-07)', async () => {
    const all = at.diskBytes;
    at.diskBytes = 10_000_000;
    try {
      await at.start();
      const row = await ended(await request());
      expect(row).toMatchObject({ state: 'failed', errorStep: 'connect', asOf: null });
      expect(row.error).toMatch(/^The copies server has 0\.0 GB left to use/);
    } finally {
      at.diskBytes = all;
    }
  });

  it('says what to solve first when the rules can’t work', async () => {
    await at.start();
    const other = await at.addSource('undecided');
    expect((await at.read(other)).error).toBeNull();
    await expect(requestRefresh(at.api, { sourceId: other, personId })).rejects.toMatchObject({
      code: 'no_slice',
    });
    const { rows } = await at.api.query<{ id: string }>(
      "SELECT id FROM source_tables WHERE source_id = $1 AND table_name = 'customers'",
      [other],
    );
    await at.api.query(
      'INSERT INTO slice_rules (source_id, root_table_id, share, row_limit) VALUES ($1, $2, 1, 1000)',
      [other, rows[0]?.id],
    );
    const row = await ended(await requestRefresh(at.api, { sourceId: other, personId }));
    expect(row).toMatchObject({ state: 'failed', errorStep: 'choose', report: null });
    expect(row.error).toMatch(/more in the plan\.$/);
    await onlyReleased();
  });

  it('reads the structure again, so a new column is left out and waits (FR-SRC-05, FR-COL-03)', async () => {
    await withClient(at.source.adminUrl, (admin) =>
      admin.query("ALTER TABLE crm.exports ADD COLUMN nickname text DEFAULT 'CANARY-new-column'"),
    );
    const waiting = async (id: string) => {
      const { rows } = await at.api.query<{ waiting: number }>(
        'SELECT waiting_columns AS waiting FROM refreshes WHERE id = $1',
        [id],
      );
      return rows[0]?.waiting ?? 0;
    };
    const find = () =>
      at.api.query<{ state: string }>(
        `SELECT r.state FROM source_columns c JOIN column_rules r ON r.column_id = c.id
         JOIN source_tables t ON t.id = c.table_id
         WHERE t.source_id = $1 AND c.column_name = 'nickname'`,
        [sourceId],
      );
    expect((await find()).rows).toEqual([]);
    await at.start();
    const id = await request();
    const before = await waiting(id);
    const row = await ended(id);
    expect(row).toMatchObject({ state: 'released', error: null });
    expect((await find()).rows).toEqual([{ state: 'needs_review' }]);
    expect(await waiting(id)).toBe(before + 1);
    const inMaster = await withClient(at.copies.adminUrl, async (admin) => {
      const name = quoteIdent(row.master ?? '');
      await admin.query(sql`ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS true`);
      try {
        return await withClient(
          urlFor(at.copies.adminUrl, { database: row.master ?? '' }),
          async (master) =>
            (await master.query('SELECT FROM crm.exports WHERE nickname IS NOT NULL')).rowCount,
        );
      } finally {
        await admin.query(sql`ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS false`);
      }
    });
    expect(inMaster).toBe(0);
  });

  it('only reports a master it has no record of', async () => {
    await withClient(at.copies.adminUrl, (admin) =>
      admin.query(sql`CREATE DATABASE ${quoteIdent('dl_m_somebodys')}`),
    );
    await at.start();
    await at.stop();
    expect(await present()).toContain('dl_m_somebodys');
    expect(at.log.join('')).toContain('has a master we have no record of');
    await withClient(at.copies.adminUrl, (admin) =>
      admin.query(sql`DROP DATABASE ${quoteIdent('dl_m_somebodys')}`),
    );
  });

  it('lets only one worker run', async () => {
    await at.start();
    const started = at.startAnother();
    await vi.waitFor(() => {
      expect(at.log.join('')).toContain('another worker is running');
    });
    await at.stop();
    await (await started).stop();
  });
});

/** LLD 5 §5. The worker is a process of its own here, and is killed without a warning. */
describe('a worker that dies', () => {
  let worker: WorkerProcess | undefined;
  beforeAll(async () => {
    // Says when a step begins, at the moment it is recorded.
    await withClient(at.meta.adminUrl, (admin) =>
      admin.query(`
        CREATE FUNCTION tell_step() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          PERFORM pg_notify('step', NEW.step); RETURN NULL;
        END $$;
        CREATE TRIGGER tell_step AFTER UPDATE ON refreshes FOR EACH ROW
          WHEN (OLD.step IS DISTINCT FROM NEW.step) EXECUTE FUNCTION tell_step()`),
    );
  });
  afterEach(() => worker?.kill());
  afterAll(async () => {
    await withClient(at.meta.adminUrl, (admin) => admin.query('DROP FUNCTION tell_step() CASCADE'));
  });

  /** Kills the worker so many milliseconds after a step began. */
  const CRASHES = [
    ['connect', 0],
    ['choose', 0],
    ['structure', 0],
    ['create', 0],
    ['create', 60],
    ['load', 0],
    ['load', 40],
    ['build', 0],
    ['build', 60],
    ['check', 0],
    ['check', 40],
    ['release', 0],
  ] as const;

  it(
    'leaves no open master, and the last one still works (NFR-REL-02)',
    { timeout: 300_000 },
    async () => {
      const before = await released();
      for (const [step, after] of CRASHES) {
        worker = await WorkerProcess.start(at);
        const id = await withClient(at.meta.adminUrl, async (admin) => {
          await admin.query('LISTEN step');
          const reached = new Promise<void>((resolve) => {
            admin.on('notification', ({ payload }) => {
              if (payload === step) resolve();
            });
          });
          const asked = await request();
          await reached;
          if (after > 0) await sleep(after);
          await worker?.kill();
          return asked;
        });
        const place = `${step} after ${after} ms`;
        const left = await find(id);
        // Nobody can be let in by a master that wasn't released: it has no copy, and is closed.
        // A master is born refusing every connection, and PUBLIC loses its rights in the next
        // statement: killed between the two, it still lets nobody in.
        const open = await onCopies(
          `SELECT datname::text AS name FROM pg_database
           WHERE datname ~ '^dl_' AND datallowconn
             AND has_database_privilege('public', oid, 'CONNECT')`,
        );
        expect(open, place).toEqual([]);

        await at.start({ tidyEveryMs: 300 });
        const row = await find(id);
        if (left.state === 'released') before.push(String(left.master));
        else {
          expect(row, place).toMatchObject({
            state: 'failed',
            error: 'The worker stopped in the middle of this refresh.',
          });
        }
        await onlyReleased();
        expect(await released(), place).toEqual(expect.arrayContaining(before.slice(-2)));
        await at.stop();
      }
      await at.start();
      expect(await ended(await request())).toMatchObject({ state: 'released' });
      await onlyReleased();
    },
  );

  it('doesn’t block the source for the next worker', async () => {
    // graphile-worker keeps the jobs of a dead worker locked for four hours.
    worker = await WorkerProcess.start(at);
    await withClient(at.source.adminUrl, async (admin) => {
      await admin.query('BEGIN; LOCK TABLE crm.customers');
      const id = await request();
      await until(id, ({ step }) => step === 'choose');
      await worker?.kill();
      await admin.query('ROLLBACK');
    });
    await at.start();
    expect((await at.read(sourceId)).error).toBeNull();
  });
});
