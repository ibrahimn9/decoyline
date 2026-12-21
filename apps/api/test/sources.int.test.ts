import { newTokenSchema, problemSchema, problemsSchema, sourceSchema } from '@decoyline/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ApiHarness } from './support.ts';

const PASSWORD = 'a long password 1';
/** Invented, and searched for afterwards. */
const SOURCE_PASSWORD = 'CANARY-source-password-7781';

describe('sources and tokens (FR-SRC-01, FR-SRC-06, FR-SRC-07, FR-API-02, NFR-SEC-01)', () => {
  let at: ApiHarness;
  let admin: string;
  let reviewer: string;
  let developer: string;
  let sourceId: string;

  beforeAll(async () => {
    at = await ApiHarness.open();
    await at.addPerson('ada@example.test', PASSWORD, true);
    const reviewerId = await at.addPerson('rex@example.test', PASSWORD);
    const developerId = await at.addPerson('dev@example.test', PASSWORD);
    admin = await at.signIn('ada@example.test', PASSWORD);
    const created = await at.send('/v1/sources', {
      method: 'POST',
      as: admin,
      body: {
        name: 'shop',
        host: 'db.internal',
        port: 5432,
        database: 'shop',
        username: 'decoyline_reader',
        password: SOURCE_PASSWORD,
        settings: { copies: 5, language: 'fr' },
      },
    });
    expect(created.status).toBe(202);
    sourceId = sourceSchema.parse(created.body).id;
    for (const [id, role] of [
      [reviewerId, 'reviewer'],
      [developerId, 'developer'],
    ] as const) {
      await at.send(`/v1/sources/${sourceId}/roles/${id}`, {
        method: 'PUT',
        as: admin,
        body: { role },
      });
    }
    reviewer = await at.signIn('rex@example.test', PASSWORD);
    developer = await at.signIn('dev@example.test', PASSWORD);
  });
  afterAll(() => at.close());

  it('seals the password, asks for a first reading and shows the address to admins only', async () => {
    const [row] = await at.admin<{ sealed: Buffer; tls: string }>(
      'SELECT sealed_password AS sealed, tls_mode AS tls FROM sources WHERE id = $1',
      [sourceId],
    );
    expect(row?.tls).toBe('verify-full');
    expect(row?.sealed.toString('latin1')).not.toContain(SOURCE_PASSWORD);
    const jobs = await at.admin<{ task: string }>(
      'SELECT task_identifier AS task FROM graphile_worker.jobs ORDER BY id',
    );
    expect(jobs).toContainEqual({ task: 'read_source' });

    const seenByAdmin = sourceSchema.parse(
      (await at.send(`/v1/sources/${sourceId}`, { as: admin })).body,
    );
    expect(seenByAdmin).toMatchObject({
      state: 'new',
      role: 'admin',
      address: { host: 'db.internal', tls_mode: 'verify-full', has_tls_authority: false },
      settings: { copies: 5, language: 'fr' },
    });
    const seenByDeveloper = sourceSchema.parse(
      (await at.send(`/v1/sources/${sourceId}`, { as: developer })).body,
    );
    expect(seenByDeveloper.role).toBe('developer');
    expect(seenByDeveloper.address).toBeUndefined();
    expect(seenByDeveloper.settings).toBeUndefined();

    for (const as of [admin, reviewer, developer]) {
      const answer = await at.send('/v1/sources', { as });
      expect(JSON.stringify(answer.body)).not.toContain(SOURCE_PASSWORD);
    }
    expect(at.log.join('\n')).not.toContain(SOURCE_PASSWORD);
    expect(JSON.stringify(await at.admin('SELECT * FROM history'))).not.toContain(SOURCE_PASSWORD);
  });

  it('lists only the sources a person has a role on', async () => {
    await at.send('/v1/sources', {
      method: 'POST',
      as: admin,
      body: {
        name: 'billing',
        host: 'db2',
        port: 5432,
        database: 'b',
        username: 'r',
        password: 'x',
      },
    });
    const names = async (as: string) =>
      ((await at.send('/v1/sources', { as })).body?.items as { name: string }[]).map(
        ({ name }) => name,
      );
    expect(await names(admin)).toEqual(['billing', 'shop']);
    expect(await names(developer)).toEqual(['shop']);
  });

  it('refuses a name that is taken', async () => {
    const answer = await at.send('/v1/sources', {
      method: 'POST',
      as: admin,
      body: { name: 'shop', host: 'db3', port: 5432, database: 'c', username: 'r', password: 'x' },
    });
    expect(answer.status).toBe(409);
    expect(problemSchema.parse(answer.body).code).toBe('name_in_use');
  });

  it('needs the password again with a new address, and reads the source again', async () => {
    const url = `/v1/sources/${sourceId}`;
    const without = await at.send(url, {
      method: 'PATCH',
      as: admin,
      body: { host: 'db.replica' },
    });
    expect(without.status).toBe(400);
    expect(problemSchema.parse(without.body).subjects).toEqual(['password']);
    const [before] = await at.admin<{ sealed: Buffer }>(
      'SELECT sealed_password AS sealed FROM sources WHERE id = $1',
      [sourceId],
    );
    const changed = await at.send(url, {
      method: 'PATCH',
      as: admin,
      body: { host: 'db.replica', password: SOURCE_PASSWORD, settings: { days: 3 } },
    });
    expect(changed.status).toBe(200);
    expect(sourceSchema.parse(changed.body)).toMatchObject({
      address: { host: 'db.replica', database: 'shop' },
      settings: { copies: 5, language: 'fr', days: 3 },
    });
    const [after] = await at.admin<{ sealed: Buffer }>(
      'SELECT sealed_password AS sealed FROM sources WHERE id = $1',
      [sourceId],
    );
    expect(after?.sealed.equals(before?.sealed ?? Buffer.alloc(0))).toBe(false);
    // Names alone keep the password.
    const renamed = await at.send(url, { method: 'PATCH', as: admin, body: { name: 'shop eu' } });
    expect(sourceSchema.parse(renamed.body).name).toBe('shop eu');
    expect(
      (await at.send(url, { method: 'PATCH', as: reviewer, body: { name: 'x' } })).status,
    ).toBe(403);
  });

  it('sets, refuses and clears a schedule, and gives a limit back to the default', async () => {
    const patch = (body: unknown) =>
      at.send(`/v1/sources/${sourceId}`, { method: 'PATCH', as: admin, body });
    const set = await patch({ schedule: '0 2 * * 1-5', settings: { copies: 5, minutes: 30 } });
    expect(set.body).toMatchObject({
      schedule: '0 2 * * 1-5',
      settings: { copies: 5, minutes: 30 },
    });
    const wrong = await patch({ schedule: '@daily' });
    expect([wrong.status, wrong.body?.subjects]).toEqual([400, ['schedule']]);
    const cleared = await patch({ schedule: null, settings: { copies: null } });
    expect(cleared.body?.schedule).toBeNull();
    expect(cleared.body?.settings).toEqual(expect.not.objectContaining({ copies: 5 }) as unknown);
    expect((cleared.body?.settings as Record<string, unknown>).minutes).toBe(30);
    const [entry] = await at.admin<{ details: unknown }>(
      `SELECT details FROM history WHERE action = 'source.changed' ORDER BY id DESC LIMIT 1`,
    );
    expect(entry?.details).toEqual({ changed: ['settings', 'schedule'] });
  });

  it('says what can’t be copied', async () => {
    await at.admin(
      `UPDATE sources SET not_copied = '[{"kind": "event trigger", "name": "audit", "reason": "needs a superuser"}]'
       WHERE id = $1`,
      [sourceId],
    );
    const answer = await at.send(`/v1/sources/${sourceId}/problems`, { as: reviewer });
    expect(problemsSchema.parse(answer.body)).toEqual({
      read_error: null,
      not_copied: [{ kind: 'event trigger', name: 'audit', reason: 'needs a superuser' }],
      tables: [],
      columns: [],
    });
    expect((await at.send(`/v1/sources/${sourceId}/problems`, { as: developer })).status).toBe(403);
  });

  it('makes tokens for one source and one role, shown once, that expire and can be revoked', async () => {
    const created = await at.send(`/v1/sources/${sourceId}/tokens`, {
      method: 'POST',
      as: admin,
      body: { name: 'ci', expires_in_days: 30 },
    });
    expect(created.status).toBe(201);
    const token = newTokenSchema.parse(created.body);
    expect(token).toMatchObject({ role: 'developer', revoked: false });
    expect(token.token).toMatch(/^dl_[A-Za-z0-9_-]{43}$/);
    expect(token.prefix).toBe(token.token.slice(0, 7));
    const listed = await at.send(`/v1/sources/${sourceId}/tokens`, { as: admin });
    expect(listed.raw).not.toContain(token.token);
    expect(JSON.stringify(await at.admin('SELECT * FROM api_tokens'))).not.toContain(token.token);

    const seen = await at.send(`/v1/sources/${sourceId}`, { as: token.token });
    expect(sourceSchema.parse(seen.body)).toMatchObject({ role: 'developer' });
    expect((await at.send('/v1/sources', { as: token.token })).body?.items).toHaveLength(1);
    expect((await at.send('/v1/session', { as: token.token })).status).toBe(403);
    expect((await at.send('/v1/people', { as: token.token })).status).toBe(403);

    const revoked = await at.send(`/v1/tokens/${token.id}`, { method: 'DELETE', as: admin });
    expect(revoked.status).toBe(204);
    const refused = await at.send(`/v1/sources/${sourceId}`, { as: token.token });
    expect(refused.status).toBe(401);
    expect(problemSchema.parse(refused.body).code).toBe('token_expired');
  });

  it('removes a source only when its name is typed again, and hides it at once', async () => {
    const url = `/v1/sources/${sourceId}`;
    const wrong = await at.send(url, { method: 'DELETE', as: admin, body: { name: 'shop' } });
    expect(wrong.status).toBe(400);
    const removed = await at.send(url, { method: 'DELETE', as: admin, body: { name: 'shop eu' } });
    expect(removed.status).toBe(202);
    expect((await at.send(url, { as: admin })).status).toBe(404);
    expect((await at.send('/v1/session', { as: developer })).body?.sources).toEqual([]);
    const jobs = await at.admin<{ task: string }>(
      "SELECT task_identifier AS task FROM graphile_worker.jobs WHERE task_identifier = 'remove_source'",
    );
    expect(jobs).toHaveLength(1);
  });
});
