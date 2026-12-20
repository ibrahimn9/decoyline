import { setTimeout as sleep } from 'node:timers/promises';

import { requestCopy, requestRefresh, saveSlice } from '@decoyline/db';
import { discover } from '@decoyline/engine/discover';
import { withSource } from '@decoyline/engine/structure';
import { addressOf } from '@decoyline/engine/test/address';
import { MASK_KEY, maskEverything } from '@decoyline/engine/test/masks';
import { openSession, urlFor, withClient } from '@decoyline/testing';
import type { Row } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { Harness } from './support.ts';

// The tenth kept free is 200 MB here, and at least 1 GB on a real disk (COPIES_DISK_GB).
const DISK_MB = 2000;

// On a really full disk PostgreSQL stops, and doesn't start again either.
describe('a refresh that needs more than the disk has (NFR-REL-03)', () => {
  let at: Harness;
  let personId: string;
  let sourceId: string;

  beforeAll(async () => {
    at = await Harness.open(undefined, { disk: `${DISK_MB}m` });
    at.diskBytes = DISK_MB * 1024 * 1024;
    personId = await at.addPerson();
    const url = urlFor(at.source.adminUrl, { database: 'large' });
    await withClient(at.source.adminUrl, (admin) => admin.query('CREATE DATABASE large'));
    await withClient(url, async (admin) => {
      await admin.query('CREATE TABLE people (id integer PRIMARY KEY, note text NOT NULL)');
      await admin.query(
        `INSERT INTO people SELECT n, 'Remark ' || n || repeat(' and so on', 100)
         FROM generate_series(1, 400000) n`,
      );
      await admin.query('ANALYZE');
      await admin.query('GRANT SELECT ON people TO decoyline_reader');
      await admin.query('REVOKE TEMP, CREATE ON DATABASE large FROM PUBLIC');
    });
    await at.start();
    const reader = urlFor(at.source.readerUrl, { database: 'large' });
    sourceId = await at.addSource('large', reader);
    expect((await at.read(sourceId)).error).toBeNull();
    const found = await withSource(addressOf(reader), (session) =>
      discover(session, { fingerprintKey: MASK_KEY, today: '2026-12-20' }),
    );
    await at.decide({ sourceId, personId }, maskEverything(found));
  });
  afterAll(async () => {
    await at.stop();
    await at.close();
  });

  const asAdmin = async <T extends Row>(text: string, values: unknown[] = []) =>
    withClient(at.meta.adminUrl, async (admin) => (await admin.query<T>(text, values)).rows);

  const request = async (share: number): Promise<string> => {
    const [table] = await asAdmin<{ id: string }>(
      "SELECT id FROM source_tables WHERE source_id = $1 AND table_name = 'people'",
      [sourceId],
    );
    await saveSlice(
      at.api,
      { sourceId, personId },
      { rootTableId: table?.id ?? '', share, rowLimit: 1_000_000, alwaysInclude: null },
    );
    return requestRefresh(at.api, { sourceId, personId });
  };
  const stateOf = async (id: string) => {
    const [row] = await asAdmin<{ state: string; step: string | null; error: string | null }>(
      `SELECT state, coalesce(error_step, step) AS step, error_message AS error
       FROM refreshes WHERE id = $1`,
      [id],
    );
    return row;
  };
  const ended = async (id: string) =>
    vi.waitFor(
      async () => {
        const row = await stateOf(id);
        expect(row?.state).toMatch(/released|failed/);
        return row;
      },
      { timeout: 60_000, interval: 100 },
    );
  const onCopies = async <T extends Row>(text: string) =>
    withClient(at.copies.adminUrl, async (admin) => (await admin.query<T>(text)).rows);
  const masters = async () =>
    withClient(at.copies.adminUrl, async (admin) => {
      const { rows } = await admin.query("SELECT FROM pg_database WHERE datname ~ '^dl_m_'");
      return rows.length;
    });

  it('doesn’t start to copy what can’t fit', async () => {
    await at.stop();
    at.diskBytes = 500_000_000;
    try {
      await at.start();
      const row = await ended(await request(100));
      expect(row).toMatchObject({ state: 'failed', step: 'choose' });
      expect(row?.error).toMatch(/^The copies server has .* left to use/);
      expect(await masters()).toBe(0);
    } finally {
      await at.stop();
      at.diskBytes = DISK_MB * 1024 * 1024;
      await at.start();
    }
  });

  it('stops when a developer fills the disk meanwhile, and harms nothing', async () => {
    expect(await ended(await request(0.5))).toMatchObject({ state: 'released' });
    const asked = { sourceId, owner: { personId }, name: 'small' };
    const { database, user, password } = await requestCopy(at.api, asked);
    const session = await vi.waitFor(
      () => openSession(urlFor(at.copies.adminUrl, { database, user, password })),
      { timeout: 30_000, interval: 200 },
    );
    const developer = session.client;
    const contents = async () => {
      const { rows } = await developer.query<{ sum: string }>(
        "SELECT count(*), md5(string_agg(id || note, '' ORDER BY id)) FROM people",
      );
      return rows[0];
    };
    const before = await contents();
    await developer.query('CREATE TABLE mine (filler text)');
    const fill = () =>
      developer.query(
        'INSERT INTO mine SELECT repeat(md5(n::text), 30) FROM generate_series(1, 10000) n',
      );
    const used = async () => {
      const [row] = await onCopies<{ used: number }>(
        `SELECT (SELECT sum(pg_database_size(oid)) FROM pg_database)
                + (SELECT sum(size) FROM pg_ls_waldir()) AS used`,
      );
      return Number(row?.used);
    };
    // Most of the disk first: the refresh fits by its estimate, but not beside what comes next.
    while ((await used()) < 1_000_000_000) await fill();

    const id = await request(40);
    await vi.waitFor(
      async () => {
        expect((await stateOf(id))?.step).toBe('load');
      },
      { timeout: 30_000, interval: 50 },
    );
    // At most about 100 MB a second with the transaction log, beside the refresh itself.
    while (!/released|failed/.test((await stateOf(id))?.state ?? 'failed')) {
      await fill();
      await sleep(200);
    }
    const stopped = await stateOf(id);
    expect(stopped?.state).toBe('failed');
    // It failed once in a full parallel run with a general error: the log says why, if again.
    const troubles = at.log.filter((line) => /"level":(40|50)/.test(line)).join('\n');
    expect(stopped?.error, troubles).toMatch(
      /^Stopped before the disk of the copies server was full\./,
    );

    // The same session goes on: the server never stopped.
    expect(await contents()).toEqual(before);
    const log = await at.copies.logs();
    expect(log.split('\n').filter((line) => /PANIC|No space left/.test(line))).toEqual([]);

    // Its unfinished master is gone. With the developer's rows away, there is room again.
    await developer.query('DROP TABLE mine');
    await session.close();
    expect(await ended(await request(0.5))).toMatchObject({ state: 'released' });
    expect(await masters()).toBe(2);
  }, 120_000);
});
