import { withClient } from '@decoyline/testing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  decideColumns,
  migrate,
  readRuleVersion,
  requestRefresh,
  startRefresh,
  undoColumnDecision,
} from '../src/index.ts';
import type { ColumnDecision, Decider } from '../src/index.ts';
import { PASSWORDS, apiUrl, startMetaServer, workerUrl } from './support.ts';
import type { MetaServer } from './support.ts';

let server: MetaServer;
let url: string;
let api: pg.Pool;
let worker: pg.Pool;
let by: Decider;
let columnId: string;

beforeAll(async () => {
  server = await startMetaServer();
  url = await server.createDatabase();
  await migrate({ url, passwords: PASSWORDS });
  api = new pg.Pool({ connectionString: apiUrl(url), max: 4 });
  worker = new pg.Pool({ connectionString: workerUrl(url), max: 4 });
  await withClient(url, async (admin) => {
    const { rows } = await admin.query<Record<'person' | 'source' | 'column', string>>(`
      WITH p AS (INSERT INTO people (email, name) VALUES ('ada@example.com', 'Ada') RETURNING id),
      s AS (INSERT INTO sources (name, host, port, database, username, sealed_password)
            VALUES ('shop', 'db.example.com', 5432, 'shop', 'reader', '\\x01') RETURNING id),
      t AS (INSERT INTO source_tables (source_id, schema_name, table_name, key_columns)
            SELECT id, 'public', 'brands', '{id}' FROM s RETURNING id),
      c AS (INSERT INTO source_columns (table_id, column_name, type_name, nullable, is_unique,
                                        generated, suggested, masks)
            SELECT id, 'name', 'text', false, false, false, 'name', '{name}' FROM t RETURNING id),
      r AS (INSERT INTO column_rules (column_id, for_type) SELECT id, 'text' FROM c),
      l AS (INSERT INTO slice_rules (source_id, root_table_id, share, sealed_always_include,
                                     always_include_count)
            SELECT s.id, t.id, 2, 'sealed', 1 FROM s, t)
      SELECT p.id AS person, s.id AS source, c.id AS "column" FROM p, s, c`);
    by = { personId: rows[0]?.person ?? '', sourceId: rows[0]?.source ?? '' };
    columnId = rows[0]?.column ?? '';
  });
});
afterAll(async () => {
  await Promise.all([api.end(), worker.end()]);
  await server.stop();
});

const decide = (change: Partial<ColumnDecision>) =>
  decideColumns(api, by, [{ columnId, forType: 'text', state: 'kept', ...change }]);
const rule = async () => (await readRuleVersion(worker, by.sourceId, await versionNow()))?.columns;

/** Asks for a refresh, notes its version and ends it. */
async function versionNow(): Promise<number> {
  const id = await requestRefresh(api, by);
  const started = await startRefresh(worker, id, `dl_m_${id}`);
  await worker.query("UPDATE refreshes SET state = 'failed' WHERE id = $1", [id]);
  return started?.rulesVersion ?? 0;
}

describe('the rules of a refresh (BR-16)', () => {
  it('get a new number when something changed, and only then', async () => {
    expect(await versionNow()).toBe(1);
    expect(await versionNow()).toBe(1);
    await decide({ reason: 'names of brands' });
    expect(await versionNow()).toBe(2);
    expect((await readRuleVersion(worker, by.sourceId, 1))?.columns[0]?.state).toBe('needs_review');
    const now = await readRuleVersion(worker, by.sourceId, 2);
    expect(now?.columns[0]).toMatchObject({ state: 'kept', explained: true, allowsNames: false });
    expect(now?.sealedAlwaysInclude).toEqual(Buffer.from('sealed'));
    await expect(api.query('SELECT sealed_always_include FROM rule_versions')).rejects.toThrow(
      'permission denied',
    );
  });

  it('say where names may be, which only a kept column can allow (BR-39)', async () => {
    await expect(
      decide({ state: 'left_out', nameHitsReason: 'brands called like people' }),
    ).rejects.toMatchObject({ code: 'names_only_in_kept' });
    await decide({ reason: 'names of brands', nameHitsReason: 'brands called like people' });
    expect((await rule())?.[0]).toMatchObject({ allowsNames: true });
    await decide({ state: 'left_out' });
    expect((await rule())?.[0]).toMatchObject({ state: 'left_out', allowsNames: false });
    await undoColumnDecision(api, by, columnId);
    expect((await rule())?.[0]).toMatchObject({ state: 'kept', allowsNames: true });
  });

  it('start once, however often the job runs', async () => {
    const id = await requestRefresh(api, by);
    expect(await startRefresh(worker, id, 'dl_m_first')).toBeDefined();
    expect(await startRefresh(worker, id, 'dl_m_second')).toBeUndefined();
  });
});
