import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ENDPOINTS } from '../src/endpoints/index.ts';
import type { Endpoint, Scope } from '../src/http/endpoint.ts';
import { hashOf } from '../src/http/secrets.ts';
import { ApiHarness } from './support.ts';

/**
 * Who may call what (LLD 6 §2, NFR-SEC-04). Written out by hand: a new endpoint fails here until
 * somebody decides, in this list, who may call it. `+token`: a token may call it too.
 */
const EXPECTED = [
  'GET /healthz public',
  'GET /readyz public',
  'POST /v1/session public',
  'GET /v1/session person',
  'DELETE /v1/session person',
  'POST /v1/invitations/:token public',
  'GET /v1/people admin',
  'POST /v1/people admin',
  'POST /v1/people/:id/invitation admin',
  'PATCH /v1/people/:id admin',
  'PUT /v1/sources/:id/roles/:personId admin by source',
  'GET /v1/sources developer+token',
  'POST /v1/sources admin',
  'GET /v1/sources/:id developer+token by source',
  'PATCH /v1/sources/:id admin by source',
  'DELETE /v1/sources/:id admin by source',
  'POST /v1/sources/:id/read reviewer by source',
  'GET /v1/sources/:id/problems reviewer by source',
  'POST /v1/sources/:id/mask-key admin by source',
  'GET /v1/sources/:id/tokens admin by source',
  'POST /v1/sources/:id/tokens admin by source',
  'DELETE /v1/tokens/:id admin by token',
  'GET /v1/sources/:id/tables developer by source',
  'GET /v1/sources/:id/columns developer by source',
  'PUT /v1/columns/:id/rule reviewer by column',
  'POST /v1/sources/:id/column-rules reviewer by source',
  'GET /v1/columns/:id/history reviewer by column',
  'GET /v1/sources/:id/objects reviewer by source',
  'PUT /v1/objects/:id/rule reviewer by object',
  'GET /v1/sources/:id/slice reviewer by source',
  'PUT /v1/sources/:id/slice reviewer by source',
  'GET /v1/sources/:id/links reviewer by source',
  'POST /v1/sources/:id/links reviewer by source',
  'PUT /v1/links/:id/rule reviewer by link',
  'DELETE /v1/links/:id reviewer by link',
  'GET /v1/sources/:id/plans reviewer by source',
  'POST /v1/sources/:id/plans reviewer by source',
  'GET /v1/plans/:id reviewer by plan',
  'POST /v1/sources/:id/refreshes reviewer+token by source',
  'GET /v1/sources/:id/refreshes developer+token by source',
  'GET /v1/refreshes/:id developer+token by refresh',
  'POST /v1/refreshes/:id/cancel reviewer by refresh',
  'GET /v1/refreshes/:id/check developer+token by refresh',
  'POST /v1/refreshes/:id/withdraw reviewer by refresh',
  'GET /v1/sources/:id/copies developer+token by source',
  'POST /v1/sources/:id/copies developer+token by source',
  'GET /v1/copies/:id developer+token by copy',
  'POST /v1/copies/:id/password developer+token by copy',
  'POST /v1/copies/:id/reset developer+token by copy',
  'PATCH /v1/copies/:id developer+token by copy',
  'DELETE /v1/copies/:id developer+token by copy',
  'GET /v1/sources/:id/history reviewer by source',
  'GET /v1/settings admin',
  'PATCH /v1/settings admin',
];

const describeOne = (one: Endpoint) =>
  `${one.method} ${one.path} ${one.access}${one.token ? '+token' : ''}${one.scope ? ` by ${one.scope}` : ''}`;
const named = (one: Endpoint) => `${one.method} ${one.path}`;

const guarded = ENDPOINTS.filter((one) => one.access !== 'public');
const scoped = ENDPOINTS.filter((one) => one.scope !== null);

describe('who may call each endpoint (LLD 6 §2, NFR-SEC-04)', () => {
  let at: ApiHarness;
  let sourceA: string;
  let sourceB: string;
  let removing: string;
  /** Somebody to name in paths that take a person. Never a caller. */
  let spare: string;
  const people = {} as Record<
    'admin' | 'developerA' | 'reviewerA' | 'reviewerB' | 'nobody',
    string
  >;
  const sessions = {} as Record<keyof typeof people, string>;
  const tokens = {} as Record<
    'developerA' | 'reviewerA' | 'reviewerB' | 'expiredA' | 'revokedA',
    string
  >;

  const sessionFor = async (personId: string): Promise<string> => {
    const secret = randomBytes(32).toString('base64url');
    await at.admin(
      `INSERT INTO sessions (token_hash, person_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')`,
      [hashOf(secret), personId],
    );
    return secret;
  };

  const tokenFor = async (
    sourceId: string,
    role: 'developer' | 'reviewer',
    state: 'valid' | 'expired' | 'revoked' = 'valid',
  ): Promise<string> => {
    const secret = `dl_${randomBytes(32).toString('base64url')}`;
    await at.admin(
      `INSERT INTO api_tokens (source_id, created_by, name, role, prefix, token_hash, expires_at,
                               revoked_at)
       VALUES ($1, $2, 'test', $3, left($4, 7), $5,
               now() + CASE WHEN $6 = 'expired' THEN interval '-1 day' ELSE interval '1 day' END,
               CASE WHEN $6 = 'revoked' THEN now() END)`,
      [sourceId, people.admin, role, secret, hashOf(secret), state],
    );
    return secret;
  };

  const refreshWithCheck = async (sourceId: string): Promise<string> => {
    const id = await at.addReleasedRefresh(sourceId);
    await at.admin(`INSERT INTO checks (refresh_id, passed, report) VALUES ($1, true, $2)`, [
      id,
      JSON.stringify({
        passed: true,
        findings: [],
        columns: { masked: 0, kept: 0, leftOut: 0, computed: 0 },
        rows: 0,
        values: 0,
        originals: { fingerprints: 0, searched: 0, short: 0, common: 0 },
        allowed: [],
        notes: [],
        jsonLosses: [],
        emptiedLinks: [],
        leftOut: [],
        limits: 'Invented.',
      }),
    ]);
    return id;
  };

  const copyOfToken = async (sourceId: string, secret: string): Promise<string> => {
    const refreshId = await at.addReleasedRefresh(sourceId);
    const [row] = await at.admin<{ id: string }>(
      `WITH part AS (SELECT substr(md5(random()::text), 1, 12) AS p)
       INSERT INTO copies (source_id, refresh_id, token_id, name, database_name, login_name, state,
                           expires_at)
       SELECT $1, $2, k.id, 'ci ' || p, 'dl_c_' || p, 'dl_u_' || p, 'ready', now() + interval '1 day'
       FROM part, api_tokens k WHERE k.token_hash = $3 RETURNING id`,
      [sourceId, refreshId, hashOf(secret)],
    );
    return row?.id ?? '';
  };

  /** One thing of each kind that a path can name, all on this source. */
  const objectsOf = async (sourceId: string): Promise<Record<Scope, string>> => {
    const one = async (text: string, values: unknown[]) =>
      (await at.admin<{ id: string }>(text, values))[0]?.id ?? '';
    const suffix = randomBytes(4).toString('hex');
    const child = await one(
      `INSERT INTO source_tables (source_id, schema_name, table_name) VALUES ($1, 'public', $2)
       RETURNING id`,
      [sourceId, `orders_${suffix}`],
    );
    const parent = await one(
      `INSERT INTO source_tables (source_id, schema_name, table_name) VALUES ($1, 'public', $2)
       RETURNING id`,
      [sourceId, `customers_${suffix}`],
    );
    return {
      source: sourceId,
      column: await one(
        `INSERT INTO source_columns (table_id, column_name, type_name, nullable, is_unique, generated)
         VALUES ($1, 'email', 'text', true, false, false) RETURNING id`,
        [parent],
      ),
      object: await one(
        `INSERT INTO source_objects (source_id, kind, identity, fingerprint, reason)
         VALUES ($1, 'trigger', $2, '\\x01', 'not read') RETURNING id`,
        [sourceId, `public.audit_${suffix}`],
      ),
      link: await one(
        `INSERT INTO source_links (source_id, child_table_id, parent_table_id, child_columns,
                                   parent_columns, declared, nullable, indexed)
         VALUES ($1, $2, $3, '{customer_id}', '{id}', true, false, true) RETURNING id`,
        [sourceId, child, parent],
      ),
      plan: await one(`INSERT INTO plans (source_id, state) VALUES ($1, 'done') RETURNING id`, [
        sourceId,
      ]),
      refresh: await refreshWithCheck(sourceId),
      copy: await at.addCopy(sourceId, people.developerA),
      token: await one(
        `INSERT INTO api_tokens (source_id, created_by, name, role, prefix, token_hash, expires_at)
         VALUES ($1, $2, 'named', 'developer', 'dl_xxxx', $3, now() + interval '1 day')
         RETURNING id`,
        [sourceId, people.admin, hashOf(randomBytes(16).toString('hex'))],
      ),
    };
  };

  const pathOf = (one: Endpoint, ids: Record<Scope, string>): string =>
    one.path
      .replace(':id', one.scope ? ids[one.scope] : spare)
      .replace(':personId', spare)
      .replace(':token', 'x'.repeat(43));

  /** Every call sends a body, so that an endpoint can't refuse for the lack of one. */
  const call = (one: Endpoint, ids: Record<Scope, string>, as?: string) =>
    at.send(pathOf(one, ids), {
      method: one.method,
      ...(one.method !== 'GET' && { body: {} }),
      ...(as !== undefined && { as }),
    });

  let idsA: Record<Scope, string>;
  let idsB: Record<Scope, string>;
  let idsRemoving: Record<Scope, string>;

  beforeAll(async () => {
    at = await ApiHarness.open();
    sourceA = await at.addSource('a');
    sourceB = await at.addSource('b');
    removing = await at.addSource('going');
    for (const name of Object.keys({
      admin: 0,
      developerA: 0,
      reviewerA: 0,
      reviewerB: 0,
      nobody: 0,
    }) as (keyof typeof people)[]) {
      people[name] = await at.addPerson(
        `${name.toLowerCase()}@example.test`,
        'unused password 1',
        name === 'admin',
      );
      sessions[name] = await sessionFor(people[name]);
    }
    spare = await at.addPerson('spare@example.test', 'unused password 1');
    await at.admin(
      `INSERT INTO source_roles (source_id, person_id, role) VALUES
         ($1, $3, 'developer'), ($1, $4, 'reviewer'), ($2, $5, 'reviewer'), ($6, $3, 'developer')`,
      [sourceA, sourceB, people.developerA, people.reviewerA, people.reviewerB, removing],
    );
    tokens.developerA = await tokenFor(sourceA, 'developer');
    tokens.reviewerA = await tokenFor(sourceA, 'reviewer');
    tokens.reviewerB = await tokenFor(sourceB, 'reviewer');
    tokens.expiredA = await tokenFor(sourceA, 'reviewer', 'expired');
    tokens.revokedA = await tokenFor(sourceA, 'reviewer', 'revoked');
    idsA = await objectsOf(sourceA);
    idsB = await objectsOf(sourceB);
    idsRemoving = await objectsOf(removing);
    await at.admin('UPDATE sources SET removing_at = now() WHERE id = $1', [removing]);
  }, 120_000);

  afterAll(() => at.close());

  // A minute passes between tests, so that the limit on tokens never decides an answer.
  beforeEach(() => {
    at.now += 61_000;
  });

  it('has a decided access for every endpoint, and no other', () => {
    expect(ENDPOINTS.map(describeOne)).toEqual(EXPECTED);
  });

  it('refuses anybody not signed in', async () => {
    for (const one of guarded) {
      const answer = await call(one, idsA);
      expect([named(one), answer.status, answer.body?.code]).toEqual([
        named(one),
        401,
        'not_signed_in',
      ]);
    }
  });

  it('refuses an expired or revoked token, and an unknown one', async () => {
    for (const one of guarded) {
      for (const token of [tokens.expiredA, tokens.revokedA]) {
        const answer = await call(one, idsA, token);
        expect([named(one), answer.status, answer.body?.code]).toEqual([
          named(one),
          401,
          'token_expired',
        ]);
      }
      const unknown = await call(one, idsA, `dl_${'z'.repeat(43)}`);
      expect([named(one), unknown.status]).toEqual([named(one), 401]);
    }
  });

  it('refuses a token where only a person may act', async () => {
    for (const one of guarded.filter((each) => !each.token)) {
      const answer = await call(one, idsA, tokens.reviewerA);
      expect([named(one), answer.status, answer.body?.code]).toEqual([
        named(one),
        403,
        'role_too_low',
      ]);
    }
  });

  it('answers 404 to a person or token with no role on the source, as if it did not exist', async () => {
    for (const one of scoped) {
      for (const as of [sessions.reviewerB, sessions.nobody]) {
        const answer = await call(one, idsA, as);
        expect([named(one), answer.status, answer.body?.code]).toEqual([
          named(one),
          404,
          'not_found',
        ]);
      }
      const byToken = await call(one, idsA, tokens.reviewerB);
      expect([named(one), byToken.status]).toEqual([named(one), one.token ? 404 : 403]);
    }
  });

  it('answers 403 to a role on the source that is too low', async () => {
    const lower = {
      developer: [],
      reviewer: [sessions.developerA, tokens.developerA],
      admin: [sessions.developerA, sessions.reviewerA],
    } as const;
    for (const one of guarded) {
      if (one.access === 'person' || one.access === 'public') continue;
      if (one.scope === null && one.access !== 'admin') continue;
      for (const as of lower[one.access]) {
        if (as.startsWith('dl_') && !one.token) continue;
        const answer = await call(one, idsA, as);
        expect([named(one), answer.status, answer.body?.code]).toEqual([
          named(one),
          403,
          'role_too_low',
        ]);
      }
    }
  });

  it('answers 404 for anything of a source that is being removed, even to an admin', async () => {
    for (const one of scoped) {
      const answer = await call(one, idsRemoving, sessions.admin);
      expect([named(one), answer.status, answer.body?.code]).toEqual([
        named(one),
        404,
        'not_found',
      ]);
    }
  });

  it('lets in the lowest caller allowed, as a person and as a token', async () => {
    const lowest = {
      person: 'nobody',
      developer: 'developerA',
      reviewer: 'reviewerA',
      admin: 'admin',
    } as const;
    for (const one of guarded) {
      if (one.access === 'public') continue;
      // Fresh things each time: an endpoint before may have deleted or ended what it was given.
      const ids = await objectsOf(sourceA);
      const callers = [await sessionFor(people[lowest[one.access]])];
      if (one.token && one.access !== 'person' && one.access !== 'admin') {
        callers.push(await tokenFor(sourceA, one.access));
      }
      for (const as of callers) {
        // A token owns only the copies it made.
        const own = as.startsWith('dl_') ? { ...ids, copy: await copyOfToken(sourceA, as) } : ids;
        const answer = await call(one, own, as);
        expect([named(one), answer.status]).not.toEqual([named(one), 401]);
        expect([named(one), [403, 404].includes(answer.status)]).toEqual([named(one), false]);
        expect([named(one), answer.status < 500]).toEqual([named(one), true]);
      }
    }
  });

  it('never answers 500 to anybody', () => {
    const failed = at.log.filter((line) => line.includes('"a request failed"'));
    expect(failed).toEqual([]);
  });

  it('finds the source from the thing named, so A’s roles don’t reach B’s things', async () => {
    for (const one of scoped) {
      for (const as of [sessions.reviewerA, tokens.reviewerA]) {
        if (as.startsWith('dl_') && !one.token) continue;
        const answer = await call(one, idsB, as);
        expect([named(one), answer.status]).toEqual([named(one), 404]);
      }
    }
  });
});
