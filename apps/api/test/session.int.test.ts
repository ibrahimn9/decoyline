import { problemSchema, sessionSchema } from '@decoyline/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { welcomeFirstAdmin } from '../src/endpoints/session.ts';
import { ApiHarness, sessionOf } from './support.ts';

const PASSWORD = 'a long password 1';

describe('signing in (FR-USR-01, NFR-SEC-02, NFR-SEC-05)', () => {
  let at: ApiHarness;
  beforeAll(async () => {
    at = await ApiHarness.open();
  });
  afterAll(() => at.close());

  it('lets the first admin in with a link from the log, once', async () => {
    const link = await welcomeFirstAdmin(at.deps);
    expect(link).toMatch(/^https:\/\/decoyline\.test\/welcome\?first=1#[A-Za-z0-9_-]{43}$/);
    expect(at.log.filter((line) => line.includes('/welcome?first=1#'))).toHaveLength(1);
    // Another start before it was used: the first link stops working.
    const second = await welcomeFirstAdmin(at.deps);
    const [old, token] = [link, second].map((one) => one?.split('#')[1]);
    const use = (secret: string | undefined, body: object) =>
      at.send(`/v1/invitations/${secret ?? ''}`, { method: 'POST', body });

    expect((await use(old, { password: PASSWORD, email: 'ada@example.test' })).status).toBe(404);
    const withoutEmail = await use(token, { password: PASSWORD });
    expect(withoutEmail.status).toBe(400);
    expect(problemSchema.parse(withoutEmail.body).subjects).toEqual(['email']);
    const used = await use(token, { password: PASSWORD, email: 'ada@example.test', name: 'Ada' });
    expect(used.status).toBe(200);
    const cookie = String(used.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly; SameSite=Lax; Secure$/);
    expect(cookie).toContain('Max-Age=43200');

    const me = await at.send('/v1/session', { as: sessionOf(used) });
    expect(sessionSchema.parse(me.body)).toMatchObject({
      person: { email: 'ada@example.test', name: 'Ada', is_admin: true },
      sources: [],
    });
    expect((await use(token, { password: PASSWORD })).status).toBe(404);
    // Now there is an admin: no more links.
    expect(await welcomeFirstAdmin(at.deps)).toBeNull();
  });

  it('stores only hashes of passwords and sessions', async () => {
    const session = await at.signIn('ada@example.test', PASSWORD);
    const [person] = await at.admin<{ hash: string }>(
      "SELECT password_hash AS hash FROM people WHERE email = 'ada@example.test'",
    );
    expect(person?.hash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=4\$/);
    const stored = await at.admin<{ text: string }>(
      'SELECT token_hash::text AS text FROM sessions',
    );
    expect(JSON.stringify(stored)).not.toContain(session);
    expect(at.log.join('\n')).not.toContain(session);
    expect(at.log.join('\n')).not.toContain(PASSWORD);
  });

  it('refuses a wrong password the same way as an unknown email', async () => {
    const wrong = await at.send('/v1/session', {
      method: 'POST',
      body: { email: 'ada@example.test', password: 'wrong password' },
      ip: '10.0.0.2',
    });
    const unknown = await at.send('/v1/session', {
      method: 'POST',
      body: { email: 'nobody@example.test', password: 'wrong password' },
      ip: '10.0.0.2',
    });
    for (const answer of [wrong, unknown]) {
      expect(answer.status).toBe(401);
      expect(problemSchema.parse(answer.body).detail).toBe('The email or the password is wrong.');
    }
  });

  it('stops after 5 wrong tries for an account, for 15 minutes', async () => {
    await at.addPerson('bo@example.test', PASSWORD);
    const tryWith = (password: string, ip: string) =>
      at.send('/v1/session', { method: 'POST', body: { email: 'BO@example.test', password }, ip });
    for (let n = 0; n < 5; n += 1)
      expect((await tryWith('wrong one', `10.0.1.${n}`)).status).toBe(401);
    // From another address too, and with the right password.
    expect((await tryWith(PASSWORD, '10.0.1.99')).status).toBe(429);
    at.now += 15 * 60_000 + 1;
    expect((await tryWith(PASSWORD, '10.0.1.99')).status).toBe(200);
  });

  it('stops after 20 wrong tries from one address', async () => {
    for (let n = 0; n < 20; n += 1) {
      const body = { email: `someone${n}@example.test`, password: 'wrong one' };
      expect((await at.send('/v1/session', { method: 'POST', body, ip: '10.0.2.1' })).status).toBe(
        401,
      );
    }
    const body = { email: 'bo@example.test', password: PASSWORD };
    expect((await at.send('/v1/session', { method: 'POST', body, ip: '10.0.2.1' })).status).toBe(
      429,
    );
    expect((await at.send('/v1/session', { method: 'POST', body, ip: '10.0.2.2' })).status).toBe(
      200,
    );
  });

  it('ends a session when its person signs out, is disabled or it expires', async () => {
    const session = await at.signIn('bo@example.test', PASSWORD);
    expect((await at.send('/v1/session', { as: session })).status).toBe(200);
    const out = await at.send('/v1/session', { method: 'DELETE', as: session });
    expect(out.status).toBe(204);
    expect(String(out.headers['set-cookie'])).toContain('Max-Age=0');
    expect((await at.send('/v1/session', { as: session })).status).toBe(401);

    const other = await at.signIn('bo@example.test', PASSWORD);
    await at.admin("UPDATE people SET disabled_at = now() WHERE email = 'bo@example.test'");
    expect((await at.send('/v1/session', { as: other })).status).toBe(401);
    const again = await at.send('/v1/session', {
      method: 'POST',
      body: { email: 'bo@example.test', password: PASSWORD },
    });
    expect(again.status).toBe(401);

    const late = await at.signIn('ada@example.test', PASSWORD);
    await at.admin("UPDATE sessions SET expires_at = now() - interval '1 second'");
    expect((await at.send('/v1/session', { as: late })).status).toBe(401);
  });

  it('needs the header of our pages for a change made with a cookie', async () => {
    const session = await at.signIn('ada@example.test', PASSWORD);
    const bare = await at.send('/v1/session', { method: 'DELETE', as: session, bare: true });
    expect(bare.status).toBe(400);
    expect((await at.send('/v1/session', { as: session })).status).toBe(200);
  });

  it('refuses a token it doesn’t know, and a malformed one', async () => {
    const unknown = await at.send('/v1/session', { as: `dl_${'a'.repeat(43)}` });
    expect(unknown.status).toBe(401);
    const odd = await at.api.inject({
      method: 'GET',
      url: '/v1/session',
      headers: { authorization: 'Basic abc' },
    });
    expect(odd.statusCode).toBe(401);
  });

  it('writes who signed in to history', async () => {
    const rows = await at.admin<{ action: string }>(
      "SELECT action FROM history WHERE action LIKE 'person.%' ORDER BY id",
    );
    expect(rows.map(({ action }) => action)).toContain('person.joined');
    expect(rows.map(({ action }) => action)).toContain('person.signed_in');
  });
});
