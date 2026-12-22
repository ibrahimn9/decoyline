import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ApiHarness } from './support.ts';

/** In a key to always include. It must never come back, nor be stored readable. */
const CANARY_KEY = 'CANARY-row-key-55213';

describe('columns, objects, slice, links and plans (LLD 6 §2)', () => {
  let at: ApiHarness;
  let sourceId: string;
  let reviewer: string;
  let reviewerId: string;
  const t = {} as Record<'customers' | 'orders' | 'notes', string>;
  const c = {} as Record<'id' | 'email' | 'data' | 'customerId' | 'note', string>;
  let objectId: string;
  let declaredLink: string;

  const one = async (text: string, values: unknown[]) =>
    (await at.admin<{ id: string }>(text, values))[0]?.id ?? '';
  const table = (name: string, keys: string[]) =>
    one(
      `INSERT INTO source_tables (source_id, schema_name, table_name, key_columns, row_estimate)
       VALUES ($1, 'public', $2, $3, 1000) RETURNING id`,
      [sourceId, name, keys],
    );
  const column = async (
    tableId: string,
    name: string,
    type: string,
    extra: { suggested?: string; masks?: string[]; nullable?: boolean; paths?: unknown } = {},
  ) => {
    const id = await one(
      `INSERT INTO source_columns (table_id, column_name, type_name, nullable, is_unique, generated,
                                   suggested, confidence, reason, masks, proposed_mask, json_paths,
                                   examples)
       VALUES ($1, $2, $3, $4, false, false, $5, 90, 'The name says so.', $6,
               CASE WHEN $5 = 'email' THEN '{"kind": "email", "options": {}}'::jsonb END, $7,
               CASE WHEN $5 = 'email' THEN '{"email": "nadia@example.com"}'::jsonb ELSE '{}' END)
       RETURNING id`,
      [
        tableId,
        name,
        type,
        extra.nullable ?? true,
        extra.suggested ?? null,
        extra.masks ?? [],
        extra.paths === undefined ? null : JSON.stringify(extra.paths),
      ],
    );
    await at.admin('INSERT INTO column_rules (column_id, for_type) VALUES ($1, $2)', [id, type]);
    return id;
  };
  const send = (url: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET', body?: unknown) =>
    at.send(url, { method, as: reviewer, ...(body !== undefined && { body }) });

  beforeAll(async () => {
    at = await ApiHarness.open();
    sourceId = await at.addSource('shop');
    reviewerId = await at.addPerson('rita@example.test', 'a long password 1');
    await at.admin(
      `INSERT INTO source_roles (source_id, person_id, role) VALUES ($1, $2, 'reviewer')`,
      [sourceId, reviewerId],
    );
    reviewer = await at.signIn('rita@example.test', 'a long password 1');
    t.customers = await table('customers', ['id']);
    t.orders = await table('orders', ['id']);
    t.notes = await table('notes', []);
    c.id = await column(t.customers, 'id', 'integer', { suggested: 'plain', nullable: false });
    c.email = await column(t.customers, 'email', 'text', {
      suggested: 'email',
      masks: ['email', 'free_text', 'blank'],
    });
    c.data = await column(t.customers, 'data', 'jsonb', {
      suggested: 'json',
      masks: ['json'],
      paths: [{ path: '$.contact.phone', kind: 'phone' }],
    });
    c.customerId = await column(t.orders, 'customer_id', 'integer', { nullable: false });
    c.note = await column(t.orders, 'note', 'text', { masks: ['free_text', 'blank'] });
    await column(t.orders, 'id', 'integer', { suggested: 'plain', nullable: false });
    objectId = await one(
      `INSERT INTO source_objects (source_id, kind, identity, fingerprint, reason)
       VALUES ($1, 'view', 'public.customer_emails', '\\xabcd', 'It reads customers.email.')
       RETURNING id`,
      [sourceId],
    );
    declaredLink = await one(
      `INSERT INTO source_links (source_id, child_table_id, parent_table_id, child_columns,
                                 parent_columns, declared, nullable, indexed)
       VALUES ($1, $2, $3, '{customer_id}', '{id}', true, false, true) RETURNING id`,
      [sourceId, t.orders, t.customers],
    );
  }, 120_000);

  afterAll(() => at.close());

  it('lists tables with what waits in each, a page at a time', async () => {
    const first = await send(`/v1/sources/${sourceId}/tables?limit=2`);
    expect(first.status).toBe(200);
    expect(first.body?.items).toEqual([
      expect.objectContaining({ name: 'customers', key_columns: ['id'], columns: 3, waiting: 3 }),
      expect.objectContaining({ name: 'orders', columns: 3, waiting: 3 }),
    ]);
    const second = await send(
      `/v1/sources/${sourceId}/tables?limit=2&after=${String(first.body?.next)}`,
    );
    expect(second.body).toEqual({
      items: [expect.objectContaining({ name: 'notes', key_columns: [] })],
      next: null,
    });
  });

  it('gives up to 1,000 columns at a time, and other lists up to 200 (ADR-028)', async () => {
    expect((await send(`/v1/sources/${sourceId}/columns?limit=1000`)).status).toBe(200);
    expect((await send(`/v1/sources/${sourceId}/columns?limit=1001`)).status).toBe(400);
    expect((await send(`/v1/sources/${sourceId}/tables?limit=1000`)).status).toBe(400);
  });

  it('lists columns with their suggestion, and filters them', async () => {
    const all = await send(`/v1/sources/${sourceId}/columns`);
    expect(all.status).toBe(200);
    const email = (all.body?.items as Record<string, unknown>[]).find(({ id }) => id === c.email);
    expect(email).toEqual({
      id: c.email,
      table_id: t.customers,
      table: 'public.customers',
      name: 'email',
      type: 'text',
      nullable: true,
      unique: false,
      generated: false,
      problem: null,
      state: 'needs_review',
      suggestion: { kind: 'email', confidence: 90, reason: 'The name says so.' },
      masks: ['email', 'free_text', 'blank'],
      proposed_mask: { kind: 'email', options: {} },
      mask: null,
      reason: null,
      name_hits_reason: null,
      decided_by: null,
      decided_at: null,
      json_paths: null,
      examples: { email: 'nadia@example.com' },
    });
    const json = await send(`/v1/sources/${sourceId}/columns?kind=json`);
    expect(json.body?.items).toEqual([
      expect.objectContaining({
        id: c.data,
        json_paths: [{ path: '$.contact.phone', kind: 'phone' }],
      }),
    ]);
    const orders = await send(`/v1/sources/${sourceId}/columns?table=${t.orders}`);
    expect((orders.body?.items as unknown[]).length).toBe(3);
    const wrong = await send(`/v1/sources/${sourceId}/columns?state=maybe`);
    expect(wrong.status).toBe(400);
  });

  it('decides for one column, says what still waits, and keeps who decided', async () => {
    const answer = await send(`/v1/columns/${c.email}/rule`, 'PUT', {
      for_type: 'text',
      state: 'masked',
      mask_kind: 'email',
    });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ waiting: 5, rules_changed: false });
    const history = await send(`/v1/columns/${c.email}/history`);
    expect(history.body?.items).toHaveLength(1);
    expect(history.body).toMatchObject({
      items: [
        {
          action: 'column.masked',
          by: { id: reviewerId, name: 'rita' },
          from: { state: 'needs_review' },
          to: { state: 'masked', mask_kind: 'email', for_type: 'text' },
        },
      ],
    });
    const [row] = await at.admin<{ state: string; decided_by: string }>(
      'SELECT state, decided_by FROM column_rules WHERE column_id = $1',
      [c.email],
    );
    expect(row).toEqual({ state: 'masked', decided_by: reviewerId });
  });

  it('refuses a decision about a type that changed, a mask that does not fit, or no reason', async () => {
    const changed = await send(`/v1/columns/${c.note}/rule`, 'PUT', {
      for_type: 'varchar',
      state: 'left_out',
    });
    expect([changed.status, changed.body?.code, changed.body?.subjects]).toEqual([
      409,
      'column_changed',
      [c.note],
    ]);
    const misfit = await send(`/v1/columns/${c.note}/rule`, 'PUT', {
      for_type: 'text',
      state: 'masked',
      mask_kind: 'email',
    });
    expect([misfit.status, misfit.body?.code]).toEqual([422, 'mask_does_not_fit']);
    const silent = await send(`/v1/columns/${c.note}/rule`, 'PUT', {
      for_type: 'text',
      state: 'kept',
    });
    expect([silent.status, silent.body?.code]).toEqual([422, 'reason_required']);
  });

  it('decides for a group all or nothing', async () => {
    const refused = await send(`/v1/sources/${sourceId}/column-rules`, 'POST', {
      rules: [
        { column_id: c.id, for_type: 'integer', state: 'kept' },
        { column_id: c.note, for_type: 'text', state: 'kept' },
      ],
    });
    expect([refused.status, refused.body?.subjects]).toEqual([422, [c.note]]);
    const [id] = await at.admin<{ state: string }>(
      'SELECT state FROM column_rules WHERE column_id = $1',
      [c.id],
    );
    expect(id?.state).toBe('needs_review');

    const twice = await send(`/v1/sources/${sourceId}/column-rules`, 'POST', {
      rules: [
        { column_id: c.id, for_type: 'integer', state: 'kept' },
        { column_id: c.id, for_type: 'integer', state: 'left_out' },
      ],
    });
    expect(twice.status).toBe(400);

    const saved = await send(`/v1/sources/${sourceId}/column-rules`, 'POST', {
      rules: [
        { column_id: c.id, for_type: 'integer', state: 'kept' },
        { column_id: c.note, for_type: 'text', state: 'kept', reason: 'Invented test notes' },
      ],
    });
    expect(saved.body).toEqual({ waiting: 3, rules_changed: false });
  });

  it('keeps or leaves out a definition, only as it was shown', async () => {
    const list = await send(`/v1/sources/${sourceId}/objects`);
    expect(list.body?.items).toEqual([
      {
        id: objectId,
        kind: 'view',
        identity: 'public.customer_emails',
        reason: 'It reads customers.email.',
        fingerprint: 'abcd',
        rule: null,
      },
    ]);
    const old = await send(`/v1/objects/${objectId}/rule`, 'PUT', {
      fingerprint: 'abce',
      keep: false,
      reason: 'Reads emails',
    });
    expect([old.status, old.body?.code]).toEqual([409, 'column_changed']);
    const decided = await send(`/v1/objects/${objectId}/rule`, 'PUT', {
      fingerprint: 'abcd',
      keep: false,
      reason: 'Reads emails',
    });
    expect(decided.body?.rule).toEqual(
      expect.objectContaining({ keep: false, reason: 'Reads emails', current: true }),
    );
  });

  it('has no slice at first, and refuses a plan until one is chosen', async () => {
    expect((await send(`/v1/sources/${sourceId}/slice`)).raw).toBe('null');
    const plan = await send(`/v1/sources/${sourceId}/plans`, 'POST');
    expect([plan.status, plan.body?.code]).toEqual([400, 'invalid_request']);
  });

  it('saves a slice and seals the keys to always include', async () => {
    const noKey = await send(`/v1/sources/${sourceId}/slice`, 'PUT', {
      root_table_id: t.notes,
      share: 2,
    });
    expect(noKey.status).toBe(400);
    const wide = await send(`/v1/sources/${sourceId}/slice`, 'PUT', {
      root_table_id: t.customers,
      share: 2,
      always_include: [[CANARY_KEY, 'two']],
    });
    expect([wide.status, wide.body?.subjects]).toEqual([400, [t.customers]]);
    const saved = await send(`/v1/sources/${sourceId}/slice`, 'PUT', {
      root_table_id: t.customers,
      share: 2.5,
      always_include: [[CANARY_KEY], ['42']],
    });
    expect(saved.body).toEqual({
      root_table_id: t.customers,
      root: 'public.customers',
      share: 2.5,
      row_limit: 50_000_000,
      always_include: 2,
    });
    const kept = await send(`/v1/sources/${sourceId}/slice`, 'PUT', {
      root_table_id: t.customers,
      share: 3,
    });
    expect(kept.body?.always_include).toBe(2);
    const [stored] = await at.admin<{ sealed: Buffer }>(
      'SELECT sealed_always_include AS sealed FROM slice_rules WHERE source_id = $1',
      [sourceId],
    );
    expect(stored?.sealed.includes(CANARY_KEY)).toBe(false);
  });

  it('says rules changed after a decision that differs from the last refresh', async () => {
    await at.admin(
      `INSERT INTO rule_versions (source_id, version, rules) VALUES ($1, 1, current_rules($1))`,
      [sourceId],
    );
    const same = await send(`/v1/columns/${c.customerId}/rule`, 'PUT', {
      for_type: 'integer',
      state: 'needs_review',
    });
    expect(same.body).toEqual({ waiting: 3, rules_changed: false });
    const changed = await send(`/v1/columns/${c.customerId}/rule`, 'PUT', {
      for_type: 'integer',
      state: 'left_out',
    });
    expect(changed.body).toEqual({ waiting: 2, rules_changed: true });
  });

  it('adds, changes and removes links', async () => {
    const added = await send(`/v1/sources/${sourceId}/links`, 'POST', {
      child_table_id: t.orders,
      child_columns: ['note'],
      parent_table_id: t.customers,
      parent_columns: ['email'],
    });
    expect(added.status).toBe(201);
    expect(added.body).toEqual(
      expect.objectContaining({
        child: 'public.orders',
        parent: 'public.customers',
        declared: false,
        nullable: true,
        mode: null,
        only_when: null,
      }),
    );
    const again = await send(`/v1/sources/${sourceId}/links`, 'POST', {
      child_table_id: t.orders,
      child_columns: ['note'],
      parent_table_id: t.customers,
      parent_columns: ['email'],
    });
    expect(again.status).toBe(409);
    const list = await send(`/v1/sources/${sourceId}/links`);
    expect((list.body?.items as unknown[]).length).toBe(2);

    const cut = await send(`/v1/links/${declaredLink}/rule`, 'PUT', { mode: 'cut' });
    expect([cut.status, cut.body?.code]).toEqual([422, 'link_cannot_be_cut']);
    const required = await send(`/v1/links/${declaredLink}/rule`, 'PUT', { mode: 'required' });
    expect(required.body?.mode).toBe('required');
    const declared = await send(`/v1/links/${declaredLink}`, 'DELETE');
    expect(declared.status).toBe(400);
    const removed = await send(`/v1/links/${String(added.body?.id)}`, 'DELETE');
    expect(removed.status).toBe(204);
  });

  it('waits for a plan when asked to (LLD 6 §1)', async () => {
    const waiting = send(`/v1/sources/${sourceId}/plans?wait=30`, 'POST');
    await vi.waitFor(
      async () => {
        const ended = await at.admin<{ id: string }>(
          `UPDATE plans SET state = 'failed', error = 'Not today.', finished_at = now()
           WHERE source_id = $1 AND state = 'queued' RETURNING id`,
          [sourceId],
        );
        if (ended.length === 0) throw new Error('not asked for yet');
      },
      { timeout: 10_000 },
    );
    expect((await waiting).body).toMatchObject({ state: 'failed', error: 'Not today.' });
  });

  it('asks for a plan once, and shows its result', async () => {
    const first = await send(`/v1/sources/${sourceId}/plans`, 'POST');
    expect([first.status, first.body?.state, first.body?.result]).toEqual([202, 'queued', null]);
    const second = await send(`/v1/sources/${sourceId}/plans`, 'POST');
    expect(second.body?.id).toBe(first.body?.id);
    await at.admin(
      `UPDATE plans SET state = 'done', finished_at = now(), result = $2 WHERE id = $1`,
      [
        first.body?.id,
        JSON.stringify({
          dataAsOf: '2026-12-20T09:00:00.000Z',
          root: { schema: 'public', name: 'customers' },
          share: 3,
          rows: 30,
          bytes: 4096,
          problems: [],
          warnings: [{ code: 'large', message: 'orders is large.' }],
          tables: [
            {
              schema: 'public',
              name: 'customers',
              rows: 30,
              estimate: 1000,
              reason: 'root',
              through: [],
            },
          ],
          links: [
            {
              child: { schema: 'public', name: 'orders' },
              parent: { schema: 'public', name: 'customers' },
              childColumns: ['customer_id'],
              parentColumns: ['id'],
              onlyWhen: null,
              mode: 'required',
              chosen: true,
              added: 0,
              filled: 0,
              emptied: 0,
            },
          ],
          mostRowsThrough: null,
          leftOut: [{ kind: 'view', name: 'public.customer_emails', reason: 'Left out.' }],
        }),
      ],
    );
    const list = await send(`/v1/sources/${sourceId}/plans?limit=1`);
    expect(list.body?.items).toEqual([expect.objectContaining({ id: first.body?.id })]);
    expect(list.body?.next).toBe(first.body?.id);
    const done = await send(`/v1/plans/${String(first.body?.id)}`);
    expect(done.body).toMatchObject({
      state: 'done',
      error: null,
      result: {
        data_as_of: '2026-12-20T09:00:00.000Z',
        rows: 30,
        warnings: [{ code: 'large', message: 'orders is large.' }],
        links: [{ child_columns: ['customer_id'], mode: 'required' }],
        left_out: [{ kind: 'view', name: 'public.customer_emails', reason: 'Left out.' }],
      },
    });
  });

  it('never shows the key to always include, in an answer or the log', () => {
    expect(at.log.join('\n')).not.toContain(CANARY_KEY);
    expect(at.log.filter((line) => line.includes('"a request failed"'))).toEqual([]);
  });
});
