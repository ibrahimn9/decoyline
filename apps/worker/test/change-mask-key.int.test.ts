import { requestMaskKey, requestSourceRead } from '@decoyline/db';
import { createLogger } from '@decoyline/runtime';
import { openMaskKey } from '@decoyline/runtime/secrets';
import { withClient } from '@decoyline/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { changeMaskKey } from '../src/tasks/change-mask-key.ts';
import { Harness } from './support.ts';

let at: Harness;
let personId: string;
beforeAll(async () => {
  at = await Harness.open();
  personId = await withClient(at.meta.adminUrl, async (admin) => {
    const { rows } = await admin.query<{ id: string }>(
      "INSERT INTO people (email, name) VALUES ('ada@example.com', 'Ada Example') RETURNING id",
    );
    return rows[0]?.id ?? '';
  });
});
afterAll(() => at.close());
afterEach(() => at.stop());

interface Stored {
  version: number;
  sealed: Buffer;
  prints: string;
}
const stored = async (id: string): Promise<Stored | undefined> =>
  (
    await at.pool.query<Stored>(
      `SELECT mask_key_version AS version, sealed_mask_key AS sealed,
              (SELECT string_agg(encode(fingerprint, 'hex'), ',' ORDER BY kind, identity)
               FROM source_objects o WHERE o.source_id = s.id) AS prints
       FROM sources s WHERE id = $1`,
      [id],
    )
  ).rows[0];
const waiting = async () =>
  (
    await at.pool.query<{ task: string }>(
      'SELECT task_identifier AS task FROM graphile_worker.jobs',
    )
  ).rows;

describe('changing the masking key (FR-MSK-09)', () => {
  it('makes one new key, however often it is asked, and reads the source again', async () => {
    const id = await at.addSource('shop');
    await at.start();
    await at.read(id);
    await at.stop();
    const before = await stored(id);
    if (!before) throw new Error('not stored');

    await requestMaskKey(at.api, { sourceId: id, personId });
    await requestMaskKey(at.api, { sourceId: id, personId });
    expect(await waiting()).toEqual([{ task: 'change_mask_key' }]);
    await at.start();
    const after = await vi.waitFor(
      async () => {
        const now = await stored(id);
        // The fingerprints of definitions follow the key, so they are asked about again.
        if (!now || now.prints === before.prints) throw new Error('not read again yet');
        return now;
      },
      { timeout: 30_000, interval: 100 },
    );
    await at.stop();

    expect(after.version).toBe(before.version + 1);
    const open = (sealed: Buffer) => openMaskKey(at.keys, sealed, id);
    expect((await open(after.sealed)).equals(await open(before.sealed))).toBe(false);
    const { rows } = await at.api.query(
      `SELECT action, person_id, details FROM history
       WHERE source_id = $1 AND action LIKE 'source.mask_key%' ORDER BY id`,
      [id],
    );
    const asked = { action: 'source.mask_key_requested', person_id: personId, details: {} };
    expect(rows).toEqual([
      asked,
      asked,
      { action: 'source.mask_key_changed', person_id: null, details: { version: 2 } },
    ]);
  });

  it('does nothing when the same job runs again after a crash', async () => {
    const id = await at.addSource('crashed');
    const { pool, keys } = at;
    const logger = createLogger({
      service: 'worker',
      level: 'silent',
      destination: { write: () => undefined },
    });
    const context = { pool, keys, logger, now: () => new Date() };
    await changeMaskKey(context, id, 1);
    const first = await stored(id);
    await changeMaskKey(context, id, 1);
    expect(await stored(id)).toEqual(first);
    expect(first?.version).toBe(2);
  });

  it('refuses a source that doesn’t exist', async () => {
    const nobody = { sourceId: personId, personId };
    await expect(requestMaskKey(at.api, nobody)).rejects.toMatchObject({ code: 'P0002' });
    await expect(requestSourceRead(at.api, personId)).rejects.toMatchObject({ code: 'P0002' });
  });
});
