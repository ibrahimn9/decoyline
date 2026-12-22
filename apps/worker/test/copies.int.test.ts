import { setTimeout as sleep } from 'node:timers/promises';

import {
  changeCopy,
  deleteCopy,
  renewCopyPassword,
  requestCopy,
  requestRefresh,
  resetCopy,
  withdrawRefresh,
} from '@decoyline/db';
import type { Credentials, NewCopy } from '@decoyline/db';
import {
  failureCode,
  openSession,
  searchDatabase,
  searchText,
  testedMajors,
  urlFor,
  withClient,
} from '@decoyline/testing';
import type { Client, Row } from '@decoyline/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { Harness } from './support.ts';
import { WorkerProcess } from './worker-process.ts';

const DAY = 24 * 60 * 60 * 1000;

describe.each(testedMajors())('copies on PostgreSQL %i (LLD 5 §3)', (major) => {
  let at: Harness;
  let sourceId: string;
  let ada: string;
  beforeAll(async () => {
    at = await Harness.open(major);
    ada = await at.addPerson();
    await at.start();
    sourceId = await at.addReadySource('shop', ada);
  });
  afterAll(() => at.close());
  beforeEach(async () => {
    at.log = [];
    await at.stop();
    await at.start({ tidyEveryMs: 500 });
  });
  afterEach(async () => {
    await at.stop();
    // Each test starts without copies, so that none reaches the limit because of another.
    await asAdmin("UPDATE copies SET state = 'expired' WHERE state IN ('requested', 'ready')");
  });

  const asAdmin = async <T extends Row>(text: string, values: unknown[] = []) =>
    withClient(at.meta.adminUrl, async (admin) => (await admin.query<T>(text, values)).rows);
  const onCopies = async (text: string, values: unknown[] = []) =>
    withClient(
      at.copies.adminUrl,
      async (admin) => (await admin.query<{ name: string }>(text, values)).rows,
    );

  const newMaster = async (): Promise<string> => {
    const id = await requestRefresh(at.api, { sourceId, personId: ada });
    await vi.waitFor(
      async () => {
        const rows = await asAdmin<{ state: string; error: string | null }>(
          'SELECT state, error_message AS error FROM refreshes WHERE id = $1',
          [id],
        );
        expect(rows[0]).toEqual({ state: 'released', error: null });
      },
      { timeout: 60_000, interval: 100 },
    );
    return id;
  };

  interface Copy {
    state: string;
    refresh: string | null;
    why: string | null;
    verifier: string | null;
    resetting: boolean;
  }
  const find = async (id: string): Promise<Copy | undefined> =>
    (
      await asAdmin<Copy>(
        `SELECT state, refresh_id AS refresh, why, password_verifier AS verifier,
                reset_requested_at IS NOT NULL AS resetting FROM copies WHERE id = $1`,
        [id],
      )
    )[0];
  const until = (id: string, state: string, timeout = 30_000) =>
    vi.waitFor(
      async () => {
        const copy = await find(id);
        // The whole row, so a failure says why the copy failed.
        expect(copy, JSON.stringify(copy)).toMatchObject({
          state,
          verifier: null,
          resetting: false,
        });
        return copy;
      },
      { timeout, interval: 50 },
    );
  const request = (name: string, change: Partial<NewCopy> = {}) =>
    requestCopy(at.api, { sourceId, owner: { personId: ada }, name, ...change });
  const ready = async (name: string, change: Partial<NewCopy> = {}): Promise<Credentials> => {
    const copy = await request(name, change);
    await until(copy.id, 'ready');
    return copy;
  };

  const urlOf = ({ database, user, password }: Omit<Credentials, 'id'>) =>
    urlFor(at.copies.adminUrl, { database, user, password });
  const inside = <T>(copy: Credentials, work: (client: Client) => Promise<T>) =>
    withClient(urlOf(copy), work);
  const signIn = (copy: Credentials, database = copy.database) =>
    failureCode(withClient(urlOf({ ...copy, database }), () => Promise.resolve()));
  /** What the copies server still has of it. */
  const leftOf = ({ database }: Credentials) =>
    onCopies(
      `SELECT datname::text AS name FROM pg_database WHERE datname ~ ('^dl_[cr]_' || $1)
       UNION ALL SELECT rolname::text FROM pg_roles WHERE rolname = 'dl_u_' || $1`,
      [database.slice(5)],
    );
  const by = () => ({ personId: ada });

  it('wait for a checked refresh', async () => {
    await expect(request('early')).rejects.toMatchObject({ code: 'no_checked_refresh' });
    await newMaster();
  });

  it('belong to one account that can change everything inside and reach nothing else (FR-CPY-03)', async () => {
    const [one, other] = await Promise.all([ready('one'), ready('other')]);
    await inside(one, async (client) => {
      const { rows } = await client.query<{ count: number }>(
        'SELECT count(*)::integer FROM crm.customers',
      );
      expect(rows[0]?.count).toBeGreaterThan(1);
      // A migration, as a developer would run it.
      await client.query(`
        ALTER TABLE crm.customers ADD COLUMN nickname text;
        CREATE INDEX ON crm.customers (nickname);
        CREATE TABLE crm.added (id integer PRIMARY KEY, customer_id bigint REFERENCES crm.customers);
        CREATE SCHEMA extra;
        DROP TABLE crm.attachments;
        CREATE TABLE public.mine ()`);
      const { rows: foreign } = await client.query(
        `SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.oid >= 16384 AND n.nspname !~ '^pg_' AND pg_get_userbyid(relowner) <> current_user`,
      );
      expect(foreign).toEqual([]);
      for (const statement of [
        'CREATE DATABASE x',
        'CREATE ROLE x',
        'SET ROLE dl_objects',
        'SET ROLE decoyline_copies',
        `SET ROLE ${other.user}`,
        `ALTER ROLE ${one.user} CREATEDB`,
        "COPY crm.customers TO PROGRAM 'cat'",
        'SELECT * FROM pg_authid',
      ]) {
        expect(await failureCode(client.query(statement)), statement).toBe('42501');
      }
    });
    const { rows: masters } = await at.api.query<{ name: string }>(
      "SELECT master_name AS name FROM refreshes WHERE state = 'released'",
    );
    for (const database of [other.database, 'postgres', 'template1', masters[0]?.name ?? '']) {
      expect(await signIn(one, database), database).toMatch(/^(42501|55000)$/);
    }
    for (const { database } of [one, other]) {
      const found = await withClient(urlFor(at.copies.adminUrl, { database }), searchDatabase);
      expect(found).toEqual([]);
    }
  });

  it('never write the password anywhere (FR-CPY-02)', async () => {
    const copy = await ready('secret');
    const places = [
      at.log.join(''),
      await at.meta.logs(),
      await at.copies.logs(),
      JSON.stringify(await asAdmin('SELECT * FROM copies')),
      JSON.stringify(await asAdmin('SELECT * FROM history')),
      JSON.stringify(await asAdmin('SELECT * FROM graphile_worker._private_jobs')),
    ];
    expect(places.filter((text) => text.includes(copy.password))).toEqual([]);
    expect(searchText(places.join('\n'), 'logs and tables')).toEqual([]);

    const renewed = await renewCopyPassword(at.api, copy.id, by());
    await until(copy.id, 'ready');
    expect(await signIn(copy)).toBe('28P01');
    expect(await signIn({ ...copy, password: renewed.password })).toBeUndefined();
  });

  it('can be reset, with the same address and password (FR-CPY-04)', async () => {
    const copy = await ready('again');
    await inside(copy, (client) => client.query('DROP TABLE crm.attachments CASCADE'));
    const newer = await newMaster();
    const session = await openSession(urlOf(copy));
    await resetCopy(at.api, copy.id, by());
    expect(await until(copy.id, 'ready')).toMatchObject({ refresh: newer });
    await session.ended;
    await inside(copy, (client) => client.query('SELECT FROM crm.attachments'));
    expect(await leftOf(copy)).toEqual([{ name: copy.database }, { name: copy.user }]);
  });

  it('keep to the limits of their source (BR-42)', async () => {
    const [first] = await Promise.all([ready('a'), ready('b')]);
    await expect(request('a')).rejects.toMatchObject({ code: 'name_in_use' });
    const far = new Date(Date.now() + 31 * DAY);
    await expect(request('c', { expiresAt: far })).rejects.toMatchObject({ code: 'out_of_range' });
    await ready('c', { expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000) });
    await expect(request('d')).rejects.toMatchObject({ code: 'copy_limit_reached' });

    const { rows } = await at.api.query<{ days: number }>(
      "SELECT extract(day FROM expires_at - created_at)::integer AS days FROM copies WHERE name = 'a' AND state = 'ready'",
    );
    expect(rows).toEqual([{ days: 7 }]);
    await changeCopy(at.api, first.id, by(), { expiresAt: new Date(Date.now() + 29 * DAY) });
    await expect(changeCopy(at.api, first.id, by(), { expiresAt: far })).rejects.toMatchObject({
      code: 'out_of_range',
    });
    await expect(changeCopy(at.api, first.id, by(), { name: 'b' })).rejects.toMatchObject({
      code: 'name_in_use',
    });
  });

  it('are really deleted, with their account, when asked for or expired (FR-CPY-05, FR-CPY-06)', async () => {
    const [asked, expired] = await Promise.all([ready('asked'), ready('expired')]);
    await deleteCopy(at.api, asked.id, by());
    await until(asked.id, 'deleted');
    expect(await leftOf(asked)).toEqual([]);
    expect(await leftOf(expired)).toHaveLength(2);

    // Somebody is still using it.
    const session = await openSession(urlOf(expired));
    await asAdmin('UPDATE copies SET expires_at = now() WHERE id = $1', [expired.id]);
    await until(expired.id, 'deleted');
    await session.ended;
    expect(await leftOf(expired)).toEqual([]);
    await expect(resetCopy(at.api, expired.id, by())).rejects.toMatchObject({ code: 'not_found' });
  });

  it('close when their owner is disabled', async () => {
    const bob = await at.addPerson(`Bob ${major}`);
    const copy = await ready('bobs', { owner: { personId: bob } });
    await asAdmin('UPDATE people SET disabled_at = now() WHERE id = $1', [bob]);
    await until(copy.id, 'closed');
    await vi.waitFor(
      async () => {
        expect(await signIn(copy)).toBeDefined();
      },
      { timeout: 10_000 },
    );
    expect(await leftOf(copy)).toHaveLength(2);
  });

  it('say why when there is no room for them (FR-CPY-07)', async () => {
    await at.stop();
    const all = at.diskBytes;
    at.diskBytes = 30_000_000;
    try {
      await at.start();
      const copy = await request('large');
      expect((await until(copy.id, 'failed'))?.why).toMatch(
        /^The copies server has .* left to use/,
      );
      expect(await leftOf(copy)).toEqual([]);
    } finally {
      at.diskBytes = all;
    }
  });

  it('close within a minute when their refresh is withdrawn (FR-CHK-08, BR-44)', async () => {
    await newMaster();
    const bad = await newMaster();
    const [copy, waiting] = [await ready('leaky'), await ready('spare')];
    const session = await openSession(urlOf(copy));

    await expect(
      withdrawRefresh(at.api, { sourceId, personId: ada }, bad, ' '),
    ).rejects.toMatchObject({ code: 'reason_required' });
    const asked = performance.now();
    const { closed } = await withdrawRefresh(
      at.api,
      { sourceId, personId: ada },
      bad,
      'a name in crm.orders.note',
    );
    await session.ended;
    await vi.waitFor(
      async () => {
        expect(await signIn(copy)).toBeDefined();
        expect(await signIn(waiting)).toBeDefined();
      },
      { timeout: 60_000, interval: 100 },
    );
    expect(performance.now() - asked).toBeLessThan(60_000);
    expect(closed).toBe(2);
    expect(await find(copy.id)).toMatchObject({ state: 'closed', refresh: bad });
    await expect(resetCopy(at.api, copy.id, by())).rejects.toMatchObject({ code: 'not_found' });

    // Its master goes too, and new copies come from the one before.
    const [master] = await asAdmin<{ name: string }>(
      'SELECT master_name AS name FROM refreshes WHERE id = $1',
      [bad],
    );
    await vi.waitFor(
      async () => {
        expect(
          await onCopies('SELECT datname AS name FROM pg_database WHERE datname = $1', [
            master?.name,
          ]),
        ).toEqual([]);
      },
      { timeout: 10_000 },
    );
    const next = await ready('next');
    expect((await find(next.id))?.refresh).not.toBe(bad);

    expect(await leftOf(copy)).toHaveLength(2);
    await asAdmin("UPDATE copies SET expires_at = now() WHERE state = 'closed'");
    await until(copy.id, 'deleted');
    expect(await leftOf(copy)).toEqual([]);
  });

  it(
    'are finished by the next worker when one is killed (NFR-REL-02)',
    { timeout: 240_000 },
    async () => {
      await at.stop();
      const copy = await request('crash');
      let interrupted = 0;
      for (const after of [0, 30, 80, 150, 300]) {
        const { state } = (await find(copy.id)) ?? { state: '' };
        if (state === 'ready') await resetCopy(at.api, copy.id, by());
        const worker = await WorkerProcess.start(at);
        await worker.hasJob('make_copy').catch(() => undefined);
        await sleep(after);
        await worker.kill();
        const left = await find(copy.id);
        if (left?.state === 'requested' || left?.resetting) interrupted += 1;
        // Not in our tables as ready, and still a clone without its owner's rights: never open.
        const open = await onCopies(
          "SELECT datname::text AS name FROM pg_database WHERE datname ~ '^dl_r_' AND datallowconn AND has_database_privilege('public', oid, 'CONNECT')",
        );
        expect(open).toEqual([]);
        await at.start({ tidyEveryMs: 300 });
        await until(copy.id, 'ready', 60_000);
        await inside(copy, (client) => client.query('SELECT FROM crm.customers'));
        await vi.waitFor(
          async () => {
            expect(await leftOf(copy)).toHaveLength(2);
          },
          {
            timeout: 10_000,
          },
        );
        await at.stop();
      }
      // Otherwise this test shows nothing.
      expect(interrupted).toBeGreaterThan(1);
    },
  );
});
