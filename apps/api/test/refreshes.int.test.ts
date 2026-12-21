import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ApiHarness } from './support.ts';

describe('refreshes (LLD 6 §2, FR-REF)', () => {
  let at: ApiHarness;
  let sourceId: string;
  let bare: string;
  let reviewer: string;
  let reviewerId: string;
  let developer: string;
  let token: string;

  const send = (url: string, as: string, method: 'GET' | 'POST' = 'GET', body?: unknown) =>
    at.send(url, { method, as, ...(body !== undefined && { body }) });

  beforeAll(async () => {
    at = await ApiHarness.open();
    sourceId = await at.addSource('shop');
    bare = await at.addSource('bare');
    reviewerId = await at.addPerson('rita@example.test', 'a long password 1');
    const developerId = await at.addPerson('dev@example.test', 'a long password 1');
    await at.admin(
      `INSERT INTO source_roles (source_id, person_id, role)
       VALUES ($1, $2, 'reviewer'), ($3, $2, 'reviewer'), ($1, $4, 'developer')`,
      [sourceId, reviewerId, bare, developerId],
    );
    reviewer = await at.signIn('rita@example.test', 'a long password 1');
    developer = await at.signIn('dev@example.test', 'a long password 1');
    token = await at.addToken(sourceId, 'reviewer', reviewerId);
    const [table] = await at.admin<{ id: string }>(
      `INSERT INTO source_tables (source_id, schema_name, table_name, key_columns)
       VALUES ($1, 'public', 'customers', '{id}') RETURNING id`,
      [sourceId],
    );
    await at.admin(`INSERT INTO slice_rules (source_id, root_table_id, share) VALUES ($1, $2, 5)`, [
      sourceId,
      table?.id,
    ]);
  }, 120_000);

  afterAll(() => at.close());

  it('refuses a refresh before a slice is chosen', async () => {
    const answer = await send(`/v1/sources/${bare}/refreshes`, reviewer, 'POST');
    expect([answer.status, answer.body?.code]).toEqual([400, 'invalid_request']);
  });

  it('starts one refresh at a time, and keeps who started it', async () => {
    const first = await send(`/v1/sources/${sourceId}/refreshes`, reviewer, 'POST');
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({
      state: 'queued',
      rules_version: 1,
      started_by: reviewerId,
      token_id: null,
      check_passed: null,
      tables: [],
    });
    const second = await send(`/v1/sources/${sourceId}/refreshes`, reviewer, 'POST');
    expect([second.status, second.body?.code]).toEqual([409, 'refresh_running']);

    const cancelled = await send(
      `/v1/refreshes/${String(first.body?.id)}/cancel`,
      reviewer,
      'POST',
    );
    expect(cancelled.body).toMatchObject({ state: 'cancelled', cancel_requested: true });
    const again = await send(`/v1/refreshes/${String(first.body?.id)}/cancel`, reviewer, 'POST');
    expect(again.status).toBe(400);
  });

  it('names the token that started one, so it is not taken for the schedule', async () => {
    const answer = await send(`/v1/sources/${sourceId}/refreshes`, token, 'POST');
    expect(answer.status).toBe(202);
    expect(answer.body).toMatchObject({ started_by: null, token_id: expect.any(String) as string });
    const [row] = await at.admin<{ token_id: string | null; person_id: string | null }>(
      `SELECT token_id, person_id FROM history WHERE action = 'refresh.requested'
       ORDER BY id DESC LIMIT 1`,
    );
    expect(row).toEqual({ token_id: answer.body?.token_id, person_id: null });
    await send(`/v1/refreshes/${String(answer.body?.id)}/cancel`, reviewer, 'POST');
  });

  it('lists refreshes the newest first, and shows the progress of each table', async () => {
    const refreshId = await at.addReleasedRefresh(sourceId);
    await at.admin(
      `INSERT INTO refresh_tables (refresh_id, table_label, rows_chosen, rows_read, rows_loaded)
       VALUES ($1, 'public.customers', 50, 50, 40)`,
      [refreshId],
    );
    const list = await send(`/v1/sources/${sourceId}/refreshes?limit=2`, developer);
    expect(list.status).toBe(200);
    const items = list.body?.items as { id: string }[];
    expect(items[0]?.id).toBe(refreshId);
    expect(list.body?.next).toBe(items[1]?.id);
    const rest = await send(
      `/v1/sources/${sourceId}/refreshes?after=${String(list.body?.next)}`,
      developer,
    );
    expect((rest.body?.items as unknown[]).length).toBe(1);

    const one = await send(`/v1/refreshes/${refreshId}`, developer);
    expect(one.body).toMatchObject({
      state: 'released',
      tables: [
        {
          table: 'public.customers',
          rows_chosen: 50,
          rows_read: 50,
          rows_loaded: 40,
          links_emptied: 0,
        },
      ],
    });
  });

  it('shows the leak check report, also as a file', async () => {
    const refreshId = await at.addReleasedRefresh(sourceId);
    const none = await send(`/v1/refreshes/${refreshId}/check`, developer);
    expect([none.status, none.body?.code]).toEqual([404, 'not_found']);
    await at.admin('INSERT INTO checks (refresh_id, passed, report) VALUES ($1, true, $2)', [
      refreshId,
      JSON.stringify({
        passed: true,
        findings: [],
        columns: { masked: 3, kept: 5, leftOut: 1, computed: 0 },
        rows: 1200,
        values: 3400,
        originals: { fingerprints: 900, searched: 880, short: 15, common: 5 },
        allowed: [],
        notes: ['Nothing was found.'],
        jsonLosses: [{ place: 'public.customers.data', values: 3, keys: 2 }],
        emptiedLinks: [],
        leftOut: [],
        limits: 'This check looks for original values and familiar patterns.',
      }),
    ]);
    const report = await send(`/v1/refreshes/${refreshId}/check`, token);
    expect(report.status).toBe(200);
    expect(report.body).toMatchObject({
      refresh_id: refreshId,
      passed: true,
      columns: { masked: 3, kept: 5, left_out: 1, computed: 0 },
      originals: { searched: 880 },
      json_losses: [{ place: 'public.customers.data', values: 3, keys: 2 }],
    });
    expect(report.headers['content-disposition']).toBeUndefined();
    const file = await send(`/v1/refreshes/${refreshId}/check?download=1`, developer);
    expect(file.headers['content-disposition']).toBe(
      `attachment; filename="decoyline-check-${refreshId}.json"`,
    );
  });

  it('withdraws a released refresh with a reason, and closes its copies', async () => {
    const copyId = await at.addCopy(sourceId, reviewerId);
    const [copy] = await at.admin<{ refresh_id: string }>(
      'SELECT refresh_id FROM copies WHERE id = $1',
      [copyId],
    );
    const refreshId = copy?.refresh_id ?? '';
    const silent = await send(`/v1/refreshes/${refreshId}/withdraw`, reviewer, 'POST', {
      reason: '  ',
    });
    expect(silent.status).toBe(400);
    const byDeveloper = await send(`/v1/refreshes/${refreshId}/withdraw`, developer, 'POST', {
      reason: 'A column held emails',
    });
    expect(byDeveloper.status).toBe(403);
    const done = await send(`/v1/refreshes/${refreshId}/withdraw`, reviewer, 'POST', {
      reason: 'A column held emails',
    });
    expect(done.status).toBe(202);
    expect(done.body).toMatchObject({
      copies_closed: 1,
      refresh: { state: 'withdrawn', withdrawn_reason: 'A column held emails' },
    });
    const twice = await send(`/v1/refreshes/${refreshId}/withdraw`, reviewer, 'POST', {
      reason: 'Again',
    });
    expect([twice.status, twice.body?.code]).toEqual([400, 'invalid_request']);
  });

  it('never answers 500', () => {
    expect(at.log.filter((line) => line.includes('"a request failed"'))).toEqual([]);
  });

  it('waits for the end of a refresh when asked to (LLD 6 §1)', async () => {
    const waiting = send(`/v1/sources/${sourceId}/refreshes?wait=30`, reviewer, 'POST');
    const id = await vi.waitFor(
      async () => {
        const [row] = await at.admin<{ id: string }>(
          "SELECT id FROM refreshes WHERE source_id = $1 AND state = 'queued'",
          [sourceId],
        );
        if (!row) throw new Error('not asked for yet');
        return row.id;
      },
      { timeout: 10_000 },
    );
    await send(`/v1/refreshes/${id}/cancel`, reviewer, 'POST');
    const answer = await waiting;
    expect(answer.status).toBe(202);
    expect(answer.body).toMatchObject({ id, state: 'cancelled' });
  });
});
