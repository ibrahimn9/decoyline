import { addLink, decideColumns, requestPlan, saveSlice } from '@decoyline/db';
import type { Plan } from '@decoyline/engine/plan';
import { sealRowKeys } from '@decoyline/runtime';
import { searchDatabase, searchText, withClient } from '@decoyline/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { Harness } from './support.ts';

/** The key of the canary customer. */
const CANARY_KEY = '873645129';

let at: Harness;
let sourceId: string;
let personId: string;
beforeAll(async () => {
  at = await Harness.open();
  personId = await withClient(at.meta.adminUrl, async (admin) => {
    const { rows } = await admin.query<{ id: string }>(
      "INSERT INTO people (email, name) VALUES ('ada@example.com', 'Ada Example') RETURNING id",
    );
    return rows[0]?.id ?? '';
  });
  sourceId = await at.addSource('shop');
  await at.start();
  expect(await at.read(sourceId)).toMatchObject({ error: null });
  await at.stop();

  // A reviewer keeps everything, which is the worst case for a leak.
  const { rows } = await at.api.query<{ id: string; type: string }>(
    `SELECT id, type_name AS type FROM source_columns WHERE problem IS NULL AND NOT generated`,
  );
  await decideColumns(
    at.api,
    by(),
    rows.map(({ id, type }) => ({ columnId: id, forType: type, state: 'kept', reason: 'a test' })),
  );
});
afterAll(() => at.close());
beforeEach(() => {
  at.log = [];
});
afterEach(() => at.stop());

const by = () => ({ sourceId, personId });
const tableId = async (name: string) =>
  (await at.api.query<{ id: string }>('SELECT id FROM source_tables WHERE table_name = $1', [name]))
    .rows[0]?.id ?? '';

interface Finished {
  state: string;
  result: Plan | null;
  error: string | null;
}
async function finished(planId: string): Promise<Finished> {
  return vi.waitFor(
    async () => {
      const { rows } = await at.api.query<Finished>(
        'SELECT state, result, error FROM plans WHERE id = $1 AND finished_at IS NOT NULL',
        [planId],
      );
      if (!rows[0]) throw new Error('not finished yet');
      return rows[0];
    },
    { timeout: 30_000, interval: 100 },
  );
}

async function chooseSlice(keys: string[][], sealedFor?: string) {
  const root = await tableId('customers');
  const place = { sourceId, tableId: sealedFor ?? root };
  await saveSlice(at.api, by(), {
    rootTableId: root,
    share: 5,
    rowLimit: 1_000_000,
    alwaysInclude: {
      sealed: await sealRowKeys(at.keys.publicKey, keys, place),
      count: keys.length,
      width: 1,
    },
  });
}

describe('making a plan as a job (M3)', () => {
  it('stores rows, reasons and links, and no key or other original', async () => {
    await chooseSlice([[CANARY_KEY]]);
    await addLink(at.api, by(), {
      childTableId: await tableId('attachments'),
      childColumns: ['subject_id'],
      parentTableId: await tableId('customers'),
      parentColumns: ['id'],
      onlyWhen: { column: 'subject_type', equals: 'Customer' },
    });
    await at.start();
    const { state, result, error } = await finished(await requestPlan(at.api, sourceId));
    await at.stop();

    expect({ state, error }).toEqual({ state: 'done', error: null });
    expect(result?.problems).toEqual([]);
    const table = (name: string) => result?.tables.find((one) => one.name === name);
    expect(table('customers')?.rows).toBeGreaterThan(1);
    // The canary customer's own file, through the added link.
    expect(table('attachments')).toMatchObject({ reason: 'follows' });
    expect(table('attachments')?.rows).toBeGreaterThan(0);

    expect(at.log.join('')).toContain('made the plan');
    expect(searchText(at.log.join(''), 'log of the worker')).toEqual([]);
    expect(searchText(await at.meta.logs(), 'log of our database')).toEqual([]);
    expect(await withClient(at.meta.adminUrl, (admin) => searchDatabase(admin))).toEqual([]);
  });

  it('refuses rows that were sealed for another table', async () => {
    await chooseSlice([['1']], await tableId('orders'));
    await at.start();
    expect(await finished(await requestPlan(at.api, sourceId))).toEqual({
      state: 'failed',
      result: null,
      error: 'these aren’t rows of this source’s root table.',
    });
  });

  it('protects the source from a plan that takes too long (NFR-PRD-03)', async () => {
    await chooseSlice([['1']]);
    await at.api.query('UPDATE sources SET settings = $1', [{ minutes: 0.01 }]);
    try {
      await withClient(at.source.adminUrl, async (admin) => {
        await admin.query('BEGIN; LOCK TABLE crm.customers');
        await at.start();
        expect(await finished(await requestPlan(at.api, sourceId))).toMatchObject({
          state: 'failed',
          error: 'Stopped after 0.01 minutes, to protect the source.',
        });
        await admin.query('ROLLBACK');
      });
    } finally {
      await at.api.query("UPDATE sources SET settings = '{}'");
    }
  });

  it('starts again after the worker was stopped in the middle (NFR-REL-02)', async () => {
    await chooseSlice([['1']]);
    const planId = await withClient(at.source.adminUrl, async (admin) => {
      await admin.query('BEGIN; LOCK TABLE crm.customers');
      await at.start({ stopWithinMs: 100 });
      const id = await requestPlan(at.api, sourceId);
      await vi.waitFor(
        async () => {
          const { rows } = await at.api.query('SELECT state FROM plans WHERE id = $1', [id]);
          expect(rows).toEqual([{ state: 'running' }]);
        },
        { timeout: 10_000 },
      );
      await at.stop();
      await admin.query('ROLLBACK');
      return id;
    });
    await at.start();
    expect(await finished(planId)).toMatchObject({ state: 'done' });
  });

  it('keeps to the limit of keys in memory', async () => {
    await chooseSlice([['1']]);
    await at.api.query('UPDATE sources SET settings = $1', [{ keys: 5 }]);
    await at.start();
    const { state, result } = await finished(await requestPlan(at.api, sourceId));
    await at.api.query("UPDATE sources SET settings = '{}'");
    expect(state).toBe('done');
    expect(result?.problems.map(({ code }) => code)).toEqual(['too_many_keys']);
  });
});
