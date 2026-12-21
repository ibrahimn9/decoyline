import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ApiHarness } from './support.ts';

describe('copies (LLD 6 §2-3, FR-CPY)', () => {
  let at: ApiHarness;
  let sourceId: string;
  let empty: string;
  const ids = {} as Record<'ada' | 'bob' | 'rita' | 'admin', string>;
  const as = {} as Record<'ada' | 'bob' | 'rita' | 'admin', string>;
  let token: string;

  type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
  const send = (url: string, who: string, method: Method = 'GET', body?: unknown, key?: string) =>
    at.api
      .inject({
        method,
        url,
        headers: {
          ...(who.startsWith('dl_')
            ? { authorization: `Bearer ${who}` }
            : { cookie: `decoyline_session=${who}` }),
          ...(method !== 'GET' && { 'x-decoyline-request': '1' }),
          ...(key !== undefined && { 'idempotency-key': key }),
        },
        ...(body !== undefined && { payload: body as Record<string, unknown> }),
      })
      .then((answer) => ({
        status: answer.statusCode,
        headers: answer.headers,
        body: answer.body === '' ? {} : (JSON.parse(answer.body) as Record<string, unknown>),
      }));
  const create = (who: string, body: Record<string, unknown>, key?: string, wait = '') =>
    send(`/v1/sources/${sourceId}/copies${wait}`, who, 'POST', body, key);
  const count = async () =>
    Number(
      (
        await at.admin<{ n: string }>('SELECT count(*) AS n FROM copies WHERE source_id = $1', [
          sourceId,
        ])
      )[0]?.n,
    );

  beforeAll(async () => {
    at = await ApiHarness.open();
    sourceId = await at.addSource('shop');
    empty = await at.addSource('empty');
    await at.addReleasedRefresh(sourceId);
    for (const name of ['ada', 'bob', 'rita', 'admin'] as const) {
      ids[name] = await at.addPerson(`${name}@example.test`, 'a long password 1', name === 'admin');
      as[name] = await at.signIn(`${name}@example.test`, 'a long password 1');
    }
    await at.admin(
      `INSERT INTO source_roles (source_id, person_id, role) VALUES
         ($1, $2, 'developer'), ($1, $3, 'developer'), ($1, $4, 'reviewer'), ($5, $2, 'developer')`,
      [sourceId, ids.ada, ids.bob, ids.rita, empty],
    );
    token = await at.addToken(sourceId, 'developer', ids.admin);
  }, 120_000);

  afterAll(() => at.close());

  it('refuses a copy before a refresh was checked', async () => {
    const answer = await send(`/v1/sources/${empty}/copies`, as.ada, 'POST', { name: 'x' });
    expect([answer.status, answer.body.code]).toEqual([409, 'no_checked_refresh']);
  });

  it('gives the password in the first answer only, and stores only its hash', async () => {
    const made = await create(as.ada, { name: 'ada one' });
    expect(made.status).toBe(202);
    expect(made.body).toMatchObject({
      name: 'ada one',
      state: 'requested',
      owner_id: ids.ada,
      token_id: null,
      owner_name: 'ada',
      shared: false,
      connection: { host: 'copies.test', port: 5432 },
    });
    const connection = made.body.connection as Record<string, string>;
    expect(connection.database).toMatch(/^dl_c_[a-z0-9]{12}$/);
    expect(connection.password).toMatch(/^[\w-]{32}$/);
    const [row] = await at.admin<{ verifier: string }>(
      'SELECT password_verifier AS verifier FROM copies WHERE id = $1',
      [made.body.id],
    );
    expect(row?.verifier).toMatch(/^SCRAM-SHA-256\$/);
    expect(row?.verifier).not.toContain(connection.password);

    const again = await send(`/v1/copies/${String(made.body.id)}`, as.ada);
    expect(again.status).toBe(200);
    expect((again.body.connection as Record<string, string>).password).toBeUndefined();
  });

  it('shows a copy to its owner, to everybody when shared, and to a reviewer', async () => {
    const own = await create(as.ada, { name: 'ada private' });
    const shared = await create(as.ada, { name: 'ada staging', shared: true });
    const ownUrl = `/v1/copies/${String(own.body.id)}`;
    const sharedUrl = `/v1/copies/${String(shared.body.id)}`;
    expect((await send(ownUrl, as.bob)).status).toBe(404);
    expect((await send(sharedUrl, as.bob)).status).toBe(200);
    expect((await send(ownUrl, as.rita)).status).toBe(200);

    const bobs = (await send(`/v1/sources/${sourceId}/copies`, as.bob)).body.items as {
      name: string;
    }[];
    expect(bobs.map(({ name }) => name)).toEqual(['ada staging']);
    const ritas = (await send(`/v1/sources/${sourceId}/copies`, as.rita)).body.items as unknown[];
    expect(ritas.length).toBe(await count());

    // Seeing isn't owning.
    for (const [url, method] of [
      [`${sharedUrl}/password`, 'POST'],
      [`${sharedUrl}/reset`, 'POST'],
      [sharedUrl, 'DELETE'],
    ] as const) {
      const answer = await send(url, as.bob, method);
      expect([url, answer.status, answer.body.code]).toEqual([url, 403, 'role_too_low']);
    }
    const patched = await send(sharedUrl, as.rita, 'PATCH', { name: 'mine now' });
    expect(patched.status).toBe(403);
    const deleted = await send(ownUrl, as.admin, 'DELETE');
    expect([deleted.status, deleted.body.state]).toEqual([202, 'expired']);
  });

  it('keeps to the number of copies a person may have', async () => {
    await create(as.bob, { name: 'bob one' });
    await create(as.bob, { name: 'bob two' });
    await create(as.bob, { name: 'bob three' });
    const fourth = await create(as.bob, { name: 'bob four' });
    expect([fourth.status, fourth.body.code]).toEqual([409, 'copy_limit_reached']);
  });

  it('renews the password of a ready copy, and changes name, expiry and sharing', async () => {
    const copyId = await at.addCopy(sourceId, ids.rita);
    const renewed = await send(`/v1/copies/${copyId}/password`, as.rita, 'POST');
    expect(renewed.status).toBe(200);
    expect((renewed.body.connection as Record<string, string>).password).toMatch(/^[\w-]{32}$/);

    const before = Date.now();
    const changed = await send(`/v1/copies/${copyId}`, as.rita, 'PATCH', {
      name: 'renamed',
      shared: true,
      expires_in: '2h',
    });
    expect(changed.body).toMatchObject({ name: 'renamed', shared: true });
    const expires = Date.parse(String(changed.body.expires_at));
    expect(expires - before).toBeGreaterThan(7_100_000);
    expect(expires - before).toBeLessThan(7_300_000);
    const tooLong = await send(`/v1/copies/${copyId}`, as.rita, 'PATCH', { expires_in: '90d' });
    expect([tooLong.status, tooLong.body.code]).toEqual([400, 'invalid_request']);
    const nothing = await send(`/v1/copies/${copyId}`, as.rita, 'PATCH', {});
    expect(nothing.status).toBe(400);
  });

  it('lets a token make and own copies', async () => {
    const made = await create(token, { name: 'ci-1', expires_in: '2h' });
    expect(made.status).toBe(202);
    expect(made.body).toMatchObject({ owner_id: null, token_id: expect.any(String) as string });
    const [history] = await at.admin<{ token_id: string | null }>(
      `SELECT token_id FROM history WHERE action = 'copy.requested' ORDER BY id DESC LIMIT 1`,
    );
    expect(history?.token_id).toBe(made.body.token_id);
    const list = (await send(`/v1/sources/${sourceId}/copies`, token)).body.items as {
      name: string;
    }[];
    expect(list.map(({ name }) => name)).toContain('ci-1');
    expect(list.map(({ name }) => name)).not.toContain('ada one');
  });

  it('answers a repeated request with an Idempotency-Key with the first answer, without the password', async () => {
    const before = await count();
    const first = await create(token, { name: 'ci-2' }, 'run-8841');
    const second = await create(token, { name: 'ci-2' }, 'run-8841');
    expect(second.status).toBe(202);
    expect(second.body.id).toBe(first.body.id);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect((second.body.connection as Record<string, string>).password).toBeUndefined();
    expect(await count()).toBe(before + 1);
    const [kept] = await at.admin<{ answer: unknown }>(
      `SELECT answer FROM idempotency_keys WHERE key = 'run-8841'`,
    );
    expect(JSON.stringify(kept?.answer)).not.toContain('password');

    const elsewhere = await send(
      `/v1/copies/${String(first.body.id)}/reset`,
      token,
      'POST',
      undefined,
      'run-8841',
    );
    expect([elsewhere.status, elsewhere.body.code]).toEqual([400, 'invalid_request']);
  });

  it('runs two requests with the same key at the same moment once', async () => {
    const before = await count();
    const [one, two] = await Promise.all([
      create(as.rita, { name: 'together' }, 'same-moment'),
      create(as.rita, { name: 'together' }, 'same-moment'),
    ]);
    expect(one.body.id).toBe(two.body.id);
    expect(await count()).toBe(before + 1);
  });

  it('frees the key of a request that failed', async () => {
    const wrong = await create(as.rita, { name: '' }, 'retry-me');
    expect(wrong.status).toBe(400);
    const right = await create(as.rita, { name: 'retried' }, 'retry-me');
    expect([right.status, right.body.name]).toEqual([202, 'retried']);
  });

  it('waits for the copy with ?wait, then answers as it is', async () => {
    const started = performance.now();
    const answer = await create(as.admin, { name: 'waited' }, undefined, '?wait=1');
    expect(performance.now() - started).toBeGreaterThan(900);
    // No worker runs here: the copy is still being made.
    expect([answer.status, answer.body.state]).toEqual([202, 'requested']);
    const tooLong = await create(as.admin, { name: 'x' }, undefined, '?wait=61');
    expect(tooLong.status).toBe(400);
  });

  it('never answers 500, and never logs a password', () => {
    expect(at.log.filter((line) => line.includes('"a request failed"'))).toEqual([]);
    expect(at.log.join('\n')).not.toMatch(/"password"/);
  });
});
