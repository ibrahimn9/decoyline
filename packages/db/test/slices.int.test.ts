import type { Discovery } from '@decoyline/engine/discover';
import { withClient } from '@decoyline/testing';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  addLink,
  decideLink,
  failPlan,
  finishPlan,
  migrate,
  readRules,
  removeLink,
  requestPlan,
  saveDiscovery,
  saveSlice,
  startPlan,
} from '../src/index.ts';
import type { Decider } from '../src/index.ts';
import { PASSWORDS, apiUrl, startMetaServer, workerUrl } from './support.ts';
import type { MetaServer } from './support.ts';

let server: MetaServer;
let url: string;
let api: pg.Pool;
let worker: pg.Pool;
let by: Decider;
let ids: Record<string, string>;

const asAdmin = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  withClient(url, async (admin) => (await admin.query<T>(text, values)).rows);

/** users ← orders ← files, where files point at orders or users without a foreign key. */
function shop(change: { indexes?: string[][]; nullable?: boolean } = {}): Discovery {
  const column = (
    name: string,
    nullable = false,
  ): Discovery['tables'][number]['columns'][number] => ({
    name,
    typeName: 'bigint',
    type: { family: 'integer', array: false, range: false, problem: null, base: 'x', modifier: -1 },
    operatorSchema: 'pg_catalog',
    collation: null,
    nullable,
    unique: false,
    generated: false,
    suggestion: { kind: 'plain', confidence: 70, reason: 'Numbers' },
    jsonPaths: null,
    examples: {},
  });
  const table = (
    name: string,
    columns: ReturnType<typeof column>[],
    more: Partial<Discovery['tables'][number]> = {},
  ) => ({
    schema: 'public',
    name,
    partitioned: false,
    keyColumns: ['id'],
    indexes: [],
    uniqueSets: [],
    longValues: false,
    partitionColumns: [],
    rowEstimate: 10,
    sizeBytes: 8192,
    problem: null,
    columns,
    ...more,
  });
  const name = (one: string) => ({ schema: 'public', name: one });
  return {
    version: 18,
    tables: [
      table('users', [column('id'), column('referred_by', true)]),
      table('orders', [column('id'), column('user_id')]),
      table(
        'files',
        [column('id'), column('subject_type'), column('subject_id', change.nullable ?? false)],
        { indexes: change.indexes ?? [] },
      ),
      table('logs', [column('user_id')], { keyColumns: [] }),
      table('broken', [column('id')], { problem: 'unlogged table: a replica has no rows of it' }),
    ],
    links: [
      {
        child: name('orders'),
        parent: name('users'),
        childColumns: ['user_id'],
        parentColumns: ['id'],
        nullable: false,
        matchFull: false,
        period: null,
        enforced: true,
        indexed: true,
      },
      {
        child: name('users'),
        parent: name('users'),
        childColumns: ['referred_by'],
        parentColumns: ['id'],
        nullable: true,
        matchFull: false,
        period: null,
        enforced: true,
        indexed: true,
      },
    ],
    notCopied: [],
    objects: [],
  };
}

beforeAll(async () => {
  server = await startMetaServer();
});
beforeEach(async () => {
  url = await server.createDatabase();
  await migrate({ url, passwords: PASSWORDS });
  api = new pg.Pool({ connectionString: apiUrl(url), max: 4 });
  worker = new pg.Pool({ connectionString: workerUrl(url), max: 4 });
  const [row] = await asAdmin<{ person: string; source: string }>(`
    WITH p AS (INSERT INTO people (email, name) VALUES ('ada@example.com', 'Ada Example') RETURNING id),
    s AS (INSERT INTO sources (name, host, port, database, username, sealed_password)
          VALUES ('shop', 'db.example.com', 5432, 'shop', 'reader', '\\x01') RETURNING id)
    SELECT p.id AS person, s.id AS source FROM p, s`);
  by = { sourceId: row?.source ?? '', personId: row?.person ?? '' };
  await saveDiscovery(worker, by.sourceId, shop());
  const tables = await asAdmin<{ name: string; id: string }>(
    `SELECT table_name AS name, id FROM source_tables
     UNION ALL SELECT child_columns[1], id FROM source_links`,
  );
  ids = Object.fromEntries(tables.map(({ name, id }) => [name, id]));
  return async () => {
    await Promise.all([api.end(), worker.end()]);
  };
});
afterAll(async () => {
  await server.stop();
});

const id = (name: string) => ids[name] ?? '';
const slice = (change: Partial<Parameters<typeof saveSlice>[2]> = {}) =>
  saveSlice(api, by, { rootTableId: id('users'), share: 2, rowLimit: 1000, ...change });
const history = () =>
  asAdmin<{ action: string; subject: string; details: unknown }>(
    `SELECT action, subject, details FROM history WHERE person_id IS NOT NULL ORDER BY id`,
  );
const toOrders = () => ({
  childTableId: id('files'),
  childColumns: ['subject_id'],
  parentTableId: id('orders'),
  parentColumns: ['id'],
  onlyWhen: { column: 'subject_type', equals: 'Order' },
});

describe('the rows a slice starts from (FR-SLC-01, FR-SLC-02)', () => {
  it('are saved with who chose them, and the keys stay sealed', async () => {
    await slice({ alwaysInclude: { sealed: Buffer.from('sealed'), count: 3, width: 1 } });
    await slice({ share: 0.25 });
    const rules = await readRules(worker, by.sourceId);
    expect(rules).toMatchObject({
      root: { schema: 'public', name: 'users' },
      rootTableId: id('users'),
      share: 0.25,
      rowLimit: 1000,
      sealedAlwaysInclude: Buffer.from('sealed'),
    });
    expect(rules?.columns).toContainEqual({
      schema: 'public',
      table: 'users',
      column: 'id',
      state: 'needs_review',
      maskKind: null,
      options: {},
      forType: 'bigint',
      explained: false,
      allowsNames: false,
    });
    const before = { root: 'public.users', share: 2, row_limit: 1000, always_include: 3 };
    expect((await history()).at(-1)).toEqual({
      action: 'slice.changed',
      subject: 'public.users',
      details: { from: before, to: { ...before, share: 0.25 } },
    });
    await expect(api.query('SELECT sealed_always_include FROM slice_rules')).rejects.toThrow(
      'permission denied',
    );
  });

  it('forget the old keys when the root table changes', async () => {
    const alwaysInclude = { sealed: Buffer.from('sealed'), count: 3, width: 1 };
    await slice({ alwaysInclude });
    await slice({ rootTableId: id('orders') });
    expect((await readRules(worker, by.sourceId))?.sealedAlwaysInclude).toBeNull();
    await slice({ alwaysInclude });
    await slice({ alwaysInclude: null });
    expect((await readRules(worker, by.sourceId))?.sealedAlwaysInclude).toBeNull();
  });

  it('must make sense', async () => {
    const otherSource = { ...by, sourceId: by.personId };
    for (const [attempt, code] of [
      [() => slice({ share: 0.05 }), 'out_of_range'],
      [() => slice({ share: 101 }), 'out_of_range'],
      [() => slice({ share: 1.234 }), 'out_of_range'],
      [() => slice({ share: NaN }), 'out_of_range'],
      [() => slice({ rowLimit: 0 }), 'out_of_range'],
      [() => slice({ rootTableId: id('logs') }), 'no_primary_key'],
      [() => slice({ rootTableId: id('broken') }), 'cannot_be_copied'],
      [
        () => saveSlice(api, otherSource, { rootTableId: id('users'), share: 2, rowLimit: 9 }),
        'not_found',
      ],
    ] as const) {
      await expect(attempt()).rejects.toMatchObject({ name: 'DecisionError', code });
    }
    await slice({ share: 0.29 });
    expect(await history()).toHaveLength(1);
  });
});

describe('links (FR-SLC-05, FR-SLC-06)', () => {
  it('can be added, also with a condition, and removed', async () => {
    const order = await addLink(api, by, toOrders());
    const user = await addLink(api, by, {
      ...toOrders(),
      parentTableId: id('users'),
      onlyWhen: { column: 'subject_type', equals: 'User' },
    });
    await slice();
    await decideLink(api, by, order, 'required');
    const links = (await readRules(worker, by.sourceId))?.links;
    expect(links).toMatchObject([
      {
        child: { schema: 'public', name: 'files' },
        parent: { name: 'orders' },
        childColumns: ['subject_id'],
        onlyWhen: { column: 'subject_type', equals: 'Order' },
        declared: false,
        mode: 'required',
      },
      { parent: { name: 'users' }, declared: false, mode: null },
    ]);
    await removeLink(api, by, user);
    expect((await readRules(worker, by.sourceId))?.links).toHaveLength(1);
    expect((await history()).map(({ action, subject }) => [action, subject])).toEqual([
      ['link.added', 'public.files (subject_id) to public.orders'],
      ['link.added', 'public.files (subject_id) to public.users'],
      ['slice.changed', 'public.users'],
      ['link.mode', 'public.files (subject_id) to public.orders'],
      ['link.removed', 'public.files (subject_id) to public.users'],
    ]);
  });

  it('that were added follow what the next reading finds', async () => {
    const link = await addLink(api, by, toOrders());
    const flags = () => asAdmin('SELECT nullable, indexed FROM source_links WHERE id = $1', [link]);
    expect(await flags()).toEqual([{ nullable: false, indexed: false }]);
    await saveDiscovery(
      worker,
      by.sourceId,
      shop({ nullable: true, indexes: [['subject_id', 'id']] }),
    );
    expect(await flags()).toEqual([{ nullable: true, indexed: true }]);
    await saveDiscovery(worker, by.sourceId, shop({ indexes: [['id', 'subject_id']] }));
    expect(await flags()).toEqual([{ nullable: false, indexed: false }]);
  });

  it('can be cut only if they can be empty (BR-23), and go back to their default', async () => {
    await slice();
    await decideLink(api, by, id('referred_by'), 'cut');
    const modes = async () => (await readRules(worker, by.sourceId))?.links.map(({ mode }) => mode);
    expect(await modes()).toEqual(['cut']);
    await decideLink(api, by, id('referred_by'), null);
    expect(await modes()).toEqual([]);
    expect((await history()).at(-1)?.details).toMatchObject({ from: 'cut', to: null });
    for (const mode of ['cut', 'soft'] as const) {
      await expect(decideLink(api, by, id('user_id'), mode)).rejects.toMatchObject({
        code: 'link_cannot_be_cut',
      });
    }
  });

  it('are refused when they make no sense', async () => {
    const link = toOrders();
    await addLink(api, by, link);
    for (const [attempt, code] of [
      [() => addLink(api, by, link), 'already_there'],
      [() => addLink(api, by, { ...link, parentColumns: [] }), 'columns_dont_match'],
      [
        () => addLink(api, by, { ...link, childColumns: [], parentColumns: [] }),
        'columns_dont_match',
      ],
      [() => addLink(api, by, { ...link, childColumns: ['gone'] }), 'not_found'],
      [() => addLink(api, by, { ...link, onlyWhen: { column: 'gone', equals: 'x' } }), 'not_found'],
      [() => addLink(api, by, { ...link, parentTableId: by.personId }), 'not_found'],
      [() => removeLink(api, by, id('user_id')), 'not_added_by_hand'],
      [() => removeLink(api, { ...by, sourceId: by.personId }, id('user_id')), 'not_found'],
      [() => decideLink(api, by, by.personId, 'follow'), 'not_found'],
    ] as const) {
      await expect(attempt()).rejects.toMatchObject({ name: 'DecisionError', code });
    }
  });
});

describe('a plan (FR-SLC-07)', () => {
  const stateOf = async (plan: string) =>
    (
      await api.query<{ state: string; error: string | null }>(
        'SELECT state, error FROM plans WHERE id = $1',
        [plan],
      )
    ).rows[0];

  it('waits once, however often it is asked for', async () => {
    await slice();
    const asked = await Promise.all([1, 2, 3, 4].map(() => requestPlan(api, by.sourceId)));
    expect(new Set(asked).size).toBe(1);
    const jobs = await asAdmin('SELECT task_identifier, queue_name FROM graphile_worker.jobs');
    expect(jobs).toEqual([{ task_identifier: 'make_plan', queue_name: `source:${by.sourceId}` }]);
  });

  it('runs, ends, and is not started again', async () => {
    await slice();
    const first = await requestPlan(api, by.sourceId);
    expect(await startPlan(worker, first)).toBe(by.sourceId);
    const second = await requestPlan(api, by.sourceId);
    expect(second).not.toBe(first);
    // The first one was given up, for example because its worker was killed.
    expect(await startPlan(worker, second)).toBe(by.sourceId);
    expect(await stateOf(first)).toEqual({
      state: 'failed',
      error: 'The worker stopped before this plan was ready.',
    });
    await finishPlan(worker, second, {
      dataAsOf: '2026-12-20T10:00:00Z',
      root: { schema: 'public', name: 'users' },
      share: 2,
      rows: 0,
      bytes: 0,
      problems: [],
      warnings: [],
      tables: [],
      links: [],
      mostRowsThrough: null,
      leftOut: [],
    });
    expect(await stateOf(second)).toEqual({ state: 'done', error: null });
    expect(await startPlan(worker, second)).toBeUndefined();
    expect(await startPlan(worker, by.personId)).toBeUndefined();

    const third = await requestPlan(api, by.sourceId);
    await failPlan(worker, third, 'why');
    expect(await stateOf(third)).toEqual({ state: 'failed', error: 'why' });
  });
});
