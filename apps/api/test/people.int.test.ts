import { invitationSchema, pageSchema, personSchema, problemSchema } from '@decoyline/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ApiHarness, sessionOf } from './support.ts';

const PASSWORD = 'a long password 1';

describe('people (FR-USR-02, FR-USR-03, FR-HIS-01)', () => {
  let at: ApiHarness;
  let admin: string;
  let adminId: string;
  let sourceId: string;

  beforeAll(async () => {
    at = await ApiHarness.open();
    adminId = await at.addPerson('ada@example.test', PASSWORD, true);
    admin = await at.signIn('ada@example.test', PASSWORD);
    sourceId = await at.addSource('shop');
  });
  afterAll(() => at.close());

  const invite = async (email: string, name = 'Someone') => {
    const answer = await at.send('/v1/people', {
      method: 'POST',
      as: admin,
      body: { email, name },
    });
    expect(answer.status).toBe(201);
    return invitationSchema.parse(answer.body);
  };
  const join = async (link: string) => {
    const token = link.split('#')[1] ?? '';
    return at.send(`/v1/invitations/${token}`, { method: 'POST', body: { password: PASSWORD } });
  };

  it('invites by link, which works once and lets the person in', async () => {
    const { person, link, expires_at } = await invite('bo@example.test', 'Bo');
    expect(link).toMatch(/^https:\/\/decoyline\.test\/invitation#[A-Za-z0-9_-]{43}$/);
    expect(person).toMatchObject({ email: 'bo@example.test', joined: false, is_admin: false });
    expect(Date.parse(expires_at) - Date.now()).toBeGreaterThan(6.9 * 24 * 3_600_000);
    const joined = await join(link);
    expect(joined.status).toBe(200);
    expect((await at.send('/v1/session', { as: sessionOf(joined) })).status).toBe(200);
    expect((await join(link)).status).toBe(404);
    // The link is in that one answer only: not in our database, not in the log.
    const token = link.split('#')[1] ?? '';
    expect(JSON.stringify(await at.admin('SELECT * FROM invitations'))).not.toContain(token);
    expect(at.log.join('\n')).not.toContain(token);
  });

  it('refuses an email that is taken, whatever its case', async () => {
    const answer = await at.send('/v1/people', {
      method: 'POST',
      as: admin,
      body: { email: 'BO@example.test', name: 'Bo again' },
    });
    expect(answer.status).toBe(409);
    expect(problemSchema.parse(answer.body).code).toBe('name_in_use');
  });

  it('gives a new link that ends the one before', async () => {
    const { person, link } = await invite('cy@example.test');
    const again = await at.send(`/v1/people/${person.id}/invitation`, {
      method: 'POST',
      as: admin,
    });
    expect(again.status).toBe(201);
    expect((await join(link)).status).toBe(404);
    expect((await join(invitationSchema.parse(again.body).link)).status).toBe(200);
  });

  it('lists people a page at a time', async () => {
    const first = pageSchema(personSchema).parse(
      (await at.send('/v1/people?limit=2', { as: admin })).body,
    );
    expect(first.items).toHaveLength(2);
    expect(first.next).toBe(first.items[1]?.id);
    const rest = pageSchema(personSchema).parse(
      (await at.send(`/v1/people?limit=50&after=${first.next ?? ''}`, { as: admin })).body,
    );
    const emails = [...first.items, ...rest.items].map(({ email }) => email);
    expect(emails).toEqual(['ada@example.test', 'bo@example.test', 'cy@example.test']);
    expect(rest.next).toBeNull();
  });

  it('gives and takes roles per source', async () => {
    const [bo] = await at.admin<{ id: string }>(
      "SELECT id FROM people WHERE email = 'bo@example.test'",
    );
    const url = `/v1/sources/${sourceId}/roles/${bo?.id ?? ''}`;
    expect(
      (await at.send(url, { method: 'PUT', as: admin, body: { role: 'reviewer' } })).status,
    ).toBe(200);
    const bob = await at.signIn('bo@example.test', PASSWORD);
    const me = await at.send('/v1/session', { as: bob });
    expect(me.body?.sources).toEqual([{ id: sourceId, name: 'shop', role: 'reviewer' }]);
    // A reviewer is no admin.
    expect((await at.send(url, { method: 'PUT', as: bob, body: { role: null } })).status).toBe(403);
    expect((await at.send('/v1/people', { as: bob })).status).toBe(403);
    expect((await at.send(url, { method: 'PUT', as: admin, body: { role: null } })).status).toBe(
      200,
    );
    expect((await at.send('/v1/session', { as: bob })).body?.sources).toEqual([]);
    const roles = await at.admin<{ action: string }>(
      "SELECT action FROM history WHERE action LIKE 'role.%' ORDER BY id",
    );
    expect(roles.map(({ action }) => action)).toEqual(['role.given', 'role.removed']);
  });

  it('doesn’t let an admin disable themselves or drop their own admin right', async () => {
    for (const body of [{ disabled: true }, { is_admin: false }]) {
      const answer = await at.send(`/v1/people/${adminId}`, { method: 'PATCH', as: admin, body });
      expect(answer.status).toBe(400);
    }
    const empty = await at.send(`/v1/people/${adminId}`, { method: 'PATCH', as: admin, body: {} });
    expect(empty.status).toBe(400);
  });

  it('ends the sessions and closes the copies of a disabled person, for good', async () => {
    const [bo] = await at.admin<{ id: string }>(
      "SELECT id FROM people WHERE email = 'bo@example.test'",
    );
    const boId = bo?.id ?? '';
    const session = await at.signIn('bo@example.test', PASSWORD);
    const ready = await at.addCopy(sourceId, boId, 'ready');
    const making = await at.addCopy(sourceId, boId, 'requested');
    const changed = await at.send(`/v1/people/${boId}`, {
      method: 'PATCH',
      as: admin,
      body: { disabled: true, name: 'Bo B.' },
    });
    expect(personSchema.parse(changed.body)).toMatchObject({ disabled: true, name: 'Bo B.' });
    expect((await at.send('/v1/session', { as: session })).status).toBe(401);
    const copies = await at.admin<{ id: string; state: string; why: string | null }>(
      'SELECT id, state, why FROM copies WHERE owner_id = $1 ORDER BY id',
      [boId],
    );
    expect(copies).toEqual([
      { id: ready, state: 'closed', why: 'Its owner was disabled.' },
      { id: making, state: 'expired', why: null },
    ]);
    const jobs = await at.admin("SELECT FROM graphile_worker.jobs WHERE task_identifier = 'tidy'");
    expect(jobs.length).toBeGreaterThan(0);

    const enabled = await at.send(`/v1/people/${boId}`, {
      method: 'PATCH',
      as: admin,
      body: { disabled: false },
    });
    expect(personSchema.parse(enabled.body).disabled).toBe(false);
    expect(await at.admin('SELECT state FROM copies WHERE id = $1', [ready])).toEqual([
      { state: 'closed' },
    ]);
    const actions = await at.admin<{ action: string }>(
      "SELECT action FROM history WHERE details ->> 'person_id' = $1 ORDER BY id",
      [boId],
    );
    expect(actions.map(({ action }) => action)).toEqual([
      'person.invited',
      'role.given',
      'role.removed',
      'person.renamed',
      'person.disabled',
      'person.enabled',
    ]);
  });

  it('refuses a person who isn’t there, and an id that isn’t one', async () => {
    const missing = '01900000-0000-7000-8000-000000000000';
    const body = { name: 'X' };
    expect(
      (await at.send(`/v1/people/${missing}`, { method: 'PATCH', as: admin, body })).status,
    ).toBe(404);
    expect(
      (await at.send('/v1/people/nonsense', { method: 'PATCH', as: admin, body })).status,
    ).toBe(400);
  });
});
