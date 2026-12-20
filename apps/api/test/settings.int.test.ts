import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ApiHarness } from './support.ts';

describe('default limits and history (LLD 6 §2, ADR-026)', () => {
  let at: ApiHarness;
  let admin: string;
  let adminId: string;
  let ada: string;
  let adaId: string;
  let plain: string;
  let own: string;

  beforeAll(async () => {
    at = await ApiHarness.open();
    adminId = await at.addPerson('admin@example.test', 'a long password 1', true);
    adaId = await at.addPerson('ada@example.test', 'a long password 1');
    admin = await at.signIn('admin@example.test', 'a long password 1');
    ada = await at.signIn('ada@example.test', 'a long password 1');
    plain = await at.addSource('plain');
    own = await at.addSource('own');
    await at.admin(`UPDATE sources SET settings = '{"copies": 5}' WHERE id = $1`, [own]);
    for (const sourceId of [plain, own]) {
      await at.addReleasedRefresh(sourceId);
      await at.admin(
        `INSERT INTO source_roles (source_id, person_id, role) VALUES ($1, $2, 'developer')`,
        [sourceId, adaId],
      );
    }
  }, 120_000);

  afterAll(() => at.close());

  it('shows the built-in defaults at first', async () => {
    const answer = await at.send('/v1/settings', { as: admin });
    expect(answer.status).toBe(200);
    expect(answer.body?.limits).toMatchObject({
      copies: { value: 3, chosen: false, built_in: 3, most: 1000 },
      most_days: { value: 30, chosen: false, built_in: 30, most: 365 },
    });
  });

  it('applies a chosen default to every source that sets none', async () => {
    const changed = await at.send('/v1/settings', {
      method: 'PATCH',
      as: admin,
      body: { limits: { copies: 1 } },
    });
    expect(changed.body?.limits).toMatchObject({ copies: { value: 1, chosen: true } });

    const copy = (sourceId: string, name: string) =>
      at.send(`/v1/sources/${sourceId}/copies`, { method: 'POST', as: ada, body: { name } });
    expect((await copy(plain, 'one')).status).toBe(202);
    const second = await copy(plain, 'two');
    expect([second.status, second.body?.code]).toEqual([409, 'copy_limit_reached']);
    // Its own limit wins.
    expect((await copy(own, 'one')).status).toBe(202);
    expect((await copy(own, 'two')).status).toBe(202);

    const back = await at.send('/v1/settings', {
      method: 'PATCH',
      as: admin,
      body: { limits: { copies: null } },
    });
    expect(back.body?.limits).toMatchObject({ copies: { value: 3, chosen: false } });
    expect((await copy(plain, 'two')).status).toBe(202);

    const [entry] = await at.admin<{ details: unknown }>(
      `SELECT details FROM history WHERE action = 'settings.changed' ORDER BY id LIMIT 1`,
    );
    expect(entry?.details).toEqual({ from: {}, to: { copies: 1 } });
  });

  it('refuses limits out of range, and an empty change', async () => {
    for (const body of [{ limits: { copies: 2000 } }, { limits: { copies: 0 } }, { limits: {} }]) {
      const answer = await at.send('/v1/settings', { method: 'PATCH', as: admin, body });
      expect([JSON.stringify(body), answer.status]).toEqual([JSON.stringify(body), 400]);
    }
  });

  it('lists who did what to a source, the newest first', async () => {
    const token = await at.addToken(plain, 'developer', adminId);
    await at.send(`/v1/sources/${plain}/copies`, {
      method: 'POST',
      as: token,
      body: { name: 'ci' },
    });
    await at.admin(
      `INSERT INTO history (source_id, action, subject) VALUES ($1, 'refresh.released', 'plain')`,
      [plain],
    );
    const page = await at.send(`/v1/sources/${plain}/history?limit=2`, { as: admin });
    expect(page.status).toBe(200);
    expect(page.body?.items).toMatchObject([
      { action: 'refresh.released', subject: 'plain', by: null },
      { action: 'copy.requested', by: { kind: 'token', name: 'test' } },
    ]);
    const rest = await at.send(`/v1/sources/${plain}/history?after=${String(page.body?.next)}`, {
      as: admin,
    });
    // The copy that was refused left nothing.
    expect(rest.body?.items).toMatchObject([
      { action: 'copy.requested', subject: 'two', by: { kind: 'person', id: adaId, name: 'ada' } },
      { action: 'copy.requested', subject: 'one', by: { kind: 'person', id: adaId, name: 'ada' } },
    ]);
    expect(rest.body?.next).toBeNull();
  });

  it('never answers 500', () => {
    expect(at.log.filter((line) => line.includes('"a request failed"'))).toEqual([]);
  });
});
