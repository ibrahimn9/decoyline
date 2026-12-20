import { requestCopy, requestRefresh, requestSourceRemoval } from '@decoyline/db';
import { withClient } from '@decoyline/testing';
import type { Row } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { Harness } from './support.ts';

describe('removing a source (FR-SRC-07)', () => {
  let at: Harness;
  let ada: string;
  beforeAll(async () => {
    at = await Harness.open();
    ada = await at.addPerson();
    await at.start({ tidyEveryMs: 500 });
  });
  afterAll(async () => {
    await at.stop();
    await at.close();
  });

  const asAdmin = async <T extends Row>(text: string, values: unknown[] = []) =>
    withClient(at.meta.adminUrl, async (admin) => (await admin.query<T>(text, values)).rows);
  const onCopies = async (text: string) =>
    withClient(
      at.copies.adminUrl,
      async (admin) => (await admin.query<{ name: string }>(text)).rows,
    );
  const ourDatabases = () =>
    onCopies(
      `SELECT datname::text AS name FROM pg_database WHERE datname ~ '^dl_'
       UNION ALL SELECT rolname::text FROM pg_roles WHERE rolname ~ '^dl_[bu]_'`,
    );
  const released = async (sourceId: string) => {
    const id = await requestRefresh(at.api, { sourceId, personId: ada });
    await vi.waitFor(
      async () => {
        const [row] = await asAdmin<{ state: string }>(
          'SELECT state FROM refreshes WHERE id = $1',
          [id],
        );
        expect(row?.state).toBe('released');
      },
      { timeout: 60_000, interval: 100 },
    );
  };
  const gone = (sourceId: string) =>
    vi.waitFor(
      async () => {
        expect(await asAdmin('SELECT FROM sources WHERE id = $1', [sourceId])).toEqual([]);
      },
      { timeout: 60_000, interval: 100 },
    );

  it('deletes its copies, masters, secrets and records, and keeps its history', async () => {
    const sourceId = await at.addReadySource('shop', ada);
    await released(sourceId);
    await released(sourceId);
    const copy = await requestCopy(at.api, { sourceId, owner: { personId: ada }, name: 'mine' });
    await vi.waitFor(
      async () => {
        const [row] = await asAdmin<{ state: string }>('SELECT state FROM copies WHERE id = $1', [
          copy.id,
        ]);
        expect(row?.state).toBe('ready');
      },
      { timeout: 30_000, interval: 100 },
    );
    expect((await ourDatabases()).length).toBeGreaterThanOrEqual(4);

    expect(await requestSourceRemoval(at.api, ada, sourceId, 'not its name')).toBe(false);
    expect(await requestSourceRemoval(at.api, ada, sourceId, 'shop')).toBe(true);
    await gone(sourceId);
    expect(await ourDatabases()).toEqual([]);
    for (const query of [
      'SELECT FROM source_tables WHERE source_id = $1',
      'SELECT FROM refreshes WHERE source_id = $1',
      'SELECT FROM copies WHERE source_id = $1',
      'SELECT FROM rule_versions WHERE source_id = $1',
      'SELECT FROM slice_rules WHERE source_id = $1',
    ]) {
      expect(await asAdmin(query, [sourceId])).toEqual([]);
    }
    const history = await asAdmin<{ action: string }>(
      'SELECT action FROM history WHERE source_id = $1 ORDER BY id',
      [sourceId],
    );
    expect(history.map(({ action }) => action)).toEqual(
      expect.arrayContaining(['source.removal_requested', 'source.removed', 'copy.requested']),
    );
    expect(history.at(-1)?.action).toBe('source.removed');
  });

  it('first stops a refresh that is running, and leaves no master of it', async () => {
    const sourceId = await at.addReadySource('busy', ada);
    const id = await requestRefresh(at.api, { sourceId, personId: ada });
    await vi.waitFor(
      async () => {
        const [row] = await asAdmin<{ state: string }>(
          'SELECT state FROM refreshes WHERE id = $1',
          [id],
        );
        expect(row?.state).toMatch(/reading|building|checking/);
      },
      { timeout: 30_000, interval: 20 },
    );
    expect(await requestSourceRemoval(at.api, ada, sourceId, 'busy')).toBe(true);
    await gone(sourceId);
    // The unfinished master is deleted by the refresh itself, or by tidying after it.
    await vi.waitFor(
      async () => {
        expect(await ourDatabases()).toEqual([]);
      },
      { timeout: 30_000, interval: 100 },
    );
  });
});
