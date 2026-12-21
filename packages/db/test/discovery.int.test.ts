import type { Discovery, DiscoveredColumn, DiscoveredTable } from '@decoyline/engine/discover';
import { withClient } from '@decoyline/testing';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  decideColumns,
  decideObject,
  DecisionError,
  migrate,
  saveDiscovery,
  saveReadingFailure,
  undoColumnDecision,
} from '../src/index.ts';
import { PASSWORDS, apiUrl, startMetaServer, workerUrl } from './support.ts';
import type { MetaServer } from './support.ts';

let server: MetaServer;
let url: string;
let worker: pg.Pool;
let api: pg.Pool;
let sourceId: string;
let personId: string;

beforeAll(async () => {
  server = await startMetaServer();
});
beforeEach(async () => {
  url = await server.createDatabase();
  await migrate({ url, passwords: PASSWORDS });
  worker = new pg.Pool({ connectionString: workerUrl(url), max: 4 });
  api = new pg.Pool({ connectionString: apiUrl(url), max: 4 });
  const [person, source] = await asAdmin<{ id: string }>(`
    WITH p AS (INSERT INTO people (email, name) VALUES ('ada@example.com', 'Ada Example') RETURNING id),
    s AS (INSERT INTO sources (name, host, port, database, username, sealed_password)
          VALUES ('shop', 'db.example.com', 5432, 'shop', 'reader', '\\x01') RETURNING id)
    SELECT id FROM p UNION ALL SELECT id FROM s`);
  personId = person?.id ?? '';
  sourceId = source?.id ?? '';
  return async () => {
    await Promise.all([worker.end(), api.end()]);
  };
});
afterAll(async () => {
  await server.stop();
});

const asAdmin = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  withClient(url, async (admin) => (await admin.query<T>(text, values)).rows);

function column(name: string, change: Partial<DiscoveredColumn> = {}): DiscoveredColumn {
  return {
    name,
    typeName: 'text',
    type: { family: 'text', array: false, range: false, problem: null, base: 'x', modifier: -1 },
    operatorSchema: 'pg_catalog',
    collation: null,
    nullable: true,
    unique: false,
    generated: false,
    suggestion: { kind: 'plain', confidence: 70, reason: 'Only 3 different values in 90' },
    jsonPaths: null,
    examples: {},
    ...change,
  };
}
const table = (name: string, columns: DiscoveredColumn[]): DiscoveredTable => ({
  schema: 'public',
  name,
  partitioned: false,
  keyColumns: ['id'],
  rowEstimate: 12.4,
  sizeBytes: 8192,
  indexes: [],
  uniqueSets: [],
  longValues: false,
  partitionColumns: [],
  problem: null,
  columns,
});
const discovery = (tables: DiscoveredTable[], more: Partial<Discovery> = {}): Discovery => ({
  version: 18,
  tables,
  links: [],
  notCopied: [{ kind: 'comments', name: '2', reason: 'free text written by people' }],
  objects: [],
  ...more,
});
const email = column('email', {
  suggestion: { kind: 'email', confidence: 100, reason: '9 of 9 values look like email addresses' },
});
const read = (...tables: DiscoveredTable[]) => saveDiscovery(worker, sourceId, discovery(tables));

interface Stored {
  id: string;
  name: string;
  state: string;
  type: string;
  by: string | null;
  gone: boolean;
}
async function stored(name: string): Promise<Stored> {
  const [found] = await asAdmin<Stored>(
    `SELECT c.id, column_name AS name, r.state, r.for_type AS type, r.decided_by AS by,
            c.gone_at IS NOT NULL AS gone
     FROM source_columns c JOIN column_rules r ON r.column_id = c.id
     JOIN source_tables t ON t.id = c.table_id
     WHERE concat_ws('.', t.table_name, c.column_name) = $1`,
    [name],
  );
  if (!found) throw new Error(`${name} is not stored`);
  return found;
}
const by = () => ({ sourceId, personId });
async function decide(name: string, decision: Partial<Parameters<typeof decideColumns>[2][0]>) {
  const { id } = await stored(name);
  await decideColumns(api, by(), [
    { columnId: id, forType: 'text', state: 'left_out', ...decision },
  ]);
}
const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => (error instanceof DecisionError ? error.code : error),
  );

describe('comparing with last time (LLD 2 §3)', () => {
  it('stores a first reading with every column as Needs review', async () => {
    const changes = await read(table('users', [column('id'), email]), table('odd"; --', [email]));
    expect(changes).toEqual({
      addedTables: 2,
      goneTables: 0,
      addedColumns: 3,
      goneColumns: 0,
      resetColumns: 0,
    });
    const states = await asAdmin('SELECT DISTINCT state, decided_at FROM column_rules');
    expect(states).toEqual([{ state: 'needs_review', decided_at: null }]);
    const [source] = await asAdmin('SELECT server_version, read_error, not_copied FROM sources');
    expect(source).toMatchObject({
      server_version: 18,
      read_error: null,
      not_copied: [{ kind: 'comments' }],
    });
  });

  it('changes nothing when the source didn’t change', async () => {
    await read(table('users', [email]));
    await decide('users.email', { state: 'masked', maskKind: 'email' });
    const before = await stored('users.email');
    const changes = await read(table('users', [email]));
    expect(Object.values(changes).every((count) => count === 0)).toBe(true);
    expect(await stored('users.email')).toEqual(before);
  });

  it('asks again when the type changed, and remembers what was decided', async () => {
    await read(table('users', [email]));
    await decide('users.email', { state: 'kept', reason: 'invented addresses' });
    const changes = await read(table('users', [{ ...email, typeName: 'jsonb' }]));
    expect(changes.resetColumns).toBe(1);
    expect(await stored('users.email')).toMatchObject({
      state: 'needs_review',
      type: 'jsonb',
      by: null,
    });
    const [entry] = await asAdmin(
      "SELECT subject, details, person_id FROM history WHERE action = 'column.needs_review'",
    );
    expect(entry).toMatchObject({
      subject: 'public.users.email',
      person_id: null,
      details: {
        why: 'type_changed',
        from: { state: 'kept', for_type: 'text', reason: 'invented addresses' },
        to: { for_type: 'jsonb' },
      },
    });
    // The old decision was about another type, so undo can't bring it back.
    const { id } = await stored('users.email');
    expect(await codeOf(undoColumnDecision(api, by(), id))).toBe('changed');
  });

  it('asks again when a column can no longer be copied', async () => {
    await read(table('users', [email]));
    await decide('users.email', { state: 'masked', maskKind: 'email' });
    const type = {
      family: 'other' as const,
      array: false,
      range: false,
      base: 'x',
      modifier: -1,
      problem: 'unknown type',
    };
    await read(table('users', [{ ...email, type }]));
    expect(await stored('users.email')).toMatchObject({ state: 'needs_review' });
  });

  it('keeps a decision when only NULL or the suggestion changed', async () => {
    await read(table('users', [email]));
    await decide('users.email', { state: 'masked', maskKind: 'email' });
    await read(table('users', [column('email', { nullable: false, unique: true })]));
    expect(await stored('users.email')).toMatchObject({ state: 'masked' });
  });

  it('treats a renamed column as a new one', async () => {
    await read(table('users', [email]));
    await decide('users.email', { state: 'kept', reason: 'invented addresses' });
    expect(await read(table('users', [column('mail')]))).toMatchObject({
      addedColumns: 1,
      goneColumns: 1,
    });
    expect(await stored('users.mail')).toMatchObject({ state: 'needs_review', gone: false });
    expect(await stored('users.email')).toMatchObject({ state: 'kept', gone: true });
  });

  it('gives a decision back within 90 days, and not later', async () => {
    const users = table('users', [column('id'), email]);
    for (const [days, state] of [
      [89, 'kept'],
      [91, 'needs_review'],
    ] as const) {
      await read(users);
      await decide('users.email', { state: 'kept', reason: 'invented addresses' });
      expect(await read()).toMatchObject({ goneTables: 1, goneColumns: 2 });
      await asAdmin(`UPDATE source_columns SET gone_at = now() - make_interval(days => ${days})`);
      await asAdmin(`UPDATE source_tables SET gone_at = now() - make_interval(days => ${days})`);
      expect(await read(users)).toMatchObject({ addedTables: 1, addedColumns: 2 });
      expect(await stored('users.email'), `${days} days`).toMatchObject({ state, gone: false });
    }
  });

  it('follows links, and leaves those a reviewer added', async () => {
    const tables = [table('users', [column('id')]), table('orders', [column('user_id')])];
    const link = {
      child: { schema: 'public', name: 'orders' },
      parent: { schema: 'public', name: 'users' },
      childColumns: ['user_id'],
      parentColumns: ['id'],
      nullable: true,
      matchFull: false,
      period: null,
      enforced: true,
      indexed: false,
    };
    const save = (links: Discovery['links']) =>
      saveDiscovery(worker, sourceId, discovery(tables, { links }));
    const links = () =>
      asAdmin<{ id: string }>(
        'SELECT id, declared, nullable, indexed FROM source_links ORDER BY id',
      );

    await save([link]);
    const [first] = await links();
    expect(first).toMatchObject({ declared: true, nullable: true, indexed: false });
    await save([{ ...link, nullable: false, indexed: true }]);
    expect(await links()).toEqual([{ ...first, nullable: false, indexed: true }]);

    await asAdmin(`INSERT INTO source_links (source_id, child_table_id, parent_table_id,
        child_columns, parent_columns, declared, nullable, indexed)
      SELECT source_id, child_table_id, parent_table_id, child_columns, parent_columns, false, true,
             false FROM source_links`);
    await save([]);
    expect(await links()).toMatchObject([{ declared: false }]);
  });

  it('asks again about a definition that changed', async () => {
    const save = (byte: number) =>
      saveDiscovery(
        worker,
        sourceId,
        discovery([], {
          objects: [
            {
              kind: 'view',
              identity: 'public.v',
              reason: 'Contains something that looks like email addresses',
              fingerprint: Buffer.alloc(32, byte),
            },
          ],
        }),
      );
    await save(1);
    const [object] = await asAdmin<{ id: string; fingerprint: Buffer }>(
      'SELECT id, fingerprint FROM source_objects',
    );
    if (!object) throw new Error('not stored');
    const decision = { objectId: object.id, fingerprint: object.fingerprint, keep: true };
    expect(await codeOf(decideObject(api, by(), { ...decision, reason: ' ' }))).toBe(
      'reason_required',
    );
    await decideObject(api, by(), { ...decision, reason: 'our support address' });

    await save(2);
    const current = `SELECT r.for_print = o.fingerprint AS holds
      FROM source_objects o JOIN object_rules r ON r.object_id = o.id`;
    expect(await asAdmin(current)).toEqual([{ holds: false }]);
    expect(await codeOf(decideObject(api, by(), { ...decision, reason: 'again' }))).toBe('changed');
    await saveDiscovery(worker, sourceId, discovery([]));
    expect(await asAdmin('SELECT FROM source_objects')).toEqual([]);
  });

  it('survives two readings at once', async () => {
    const users = table('users', [column('id'), email]);
    await Promise.all([read(users), read(users), read(users)]);
    expect(await asAdmin('SELECT FROM source_columns')).toHaveLength(2);
  });

  it('keeps the last good structure when a reading fails', async () => {
    await read(table('users', [email]));
    await saveReadingFailure(worker, sourceId, {
      code: 'can_write',
      message: 'reader can do more than read.',
      problems: [{ problem: 'can INSERT into public.users', fix: 'REVOKE INSERT …' }],
    });
    const [source] = await asAdmin('SELECT read_error, checked_at FROM sources');
    expect(source).toMatchObject({
      read_error: { code: 'can_write', problems: [{ fix: 'REVOKE INSERT …' }] },
      checked_at: expect.any(Date) as Date,
    });
    expect(await stored('users.email')).toMatchObject({ gone: false });
  });
});

describe('decisions (FR-COL-04 to FR-COL-06)', () => {
  beforeEach(async () => {
    const composite = {
      family: 'other' as const,
      array: false,
      range: false,
      base: 'x',
      modifier: -1,
      problem: 'composite type: it can only be left out',
    };
    const unsure = { kind: null, confidence: 0, reason: 'Nothing recognised' };
    await read(
      table('users', [
        email,
        column('status'),
        column('code', { suggestion: unsure }),
        column('contact', { type: composite, suggestion: unsure }),
        column('computed', { generated: true }),
      ]),
    );
  });

  it('asks for a reason to keep anything that isn’t plainly harmless', async () => {
    const keep = (name: string, reason?: string) =>
      codeOf(decide(name, { state: 'kept', ...(reason === undefined ? {} : { reason }) }));
    expect(await keep('users.status')).toBeUndefined();
    expect(await keep('users.email')).toBe('reason_required');
    expect(await keep('users.email', '  ')).toBe('reason_required');
    expect(await keep('users.code')).toBe('reason_required');
    expect(await keep('users.email', 'invented addresses')).toBeUndefined();
    expect(await stored('users.email')).toMatchObject({ state: 'kept', by: personId });
  });

  it('saves a group completely or not at all', async () => {
    const group = await Promise.all(['users.status', 'users.email'].map(stored));
    const decisions = group.map(({ id }) => ({
      columnId: id,
      forType: 'text',
      state: 'kept' as const,
    }));
    const failed = decideColumns(api, by(), decisions);
    await expect(failed).rejects.toMatchObject({
      code: 'reason_required',
      subjects: [group[1]?.id],
    });
    expect(await stored('users.status')).toMatchObject({ state: 'needs_review' });
    await decideColumns(
      api,
      by(),
      decisions.map((decision) => ({ ...decision, reason: 'invented data' })),
    );
    expect(await stored('users.status')).toMatchObject({ state: 'kept' });
  });

  it('refuses what can’t be copied, or was not what the person saw', async () => {
    const mask = { state: 'masked', maskKind: 'name' } as const;
    expect(await codeOf(decide('users.contact', mask))).toBe('cannot_be_copied');
    expect(await codeOf(decide('users.computed', { state: 'kept' }))).toBe('cannot_be_copied');
    expect(await codeOf(decide('users.contact', { state: 'left_out' }))).toBeUndefined();
    expect(await codeOf(decide('users.email', { ...mask, forType: 'jsonb' }))).toBe('changed');
    expect(await codeOf(decide('users.email', { state: 'masked' }))).toBe('mask_kind_required');
    const other = { sourceId: personId, personId };
    const { id } = await stored('users.email');
    const decision = { columnId: id, forType: 'text', state: 'left_out' as const };
    expect(await codeOf(decideColumns(api, other, [decision]))).toBe('not_found');
  });

  it('refuses a mask that doesn’t fit, or with options it doesn’t know (FR-MSK-05)', async () => {
    const decideOn = (name: string, maskKind: string, options = {}) =>
      codeOf(decide(name, { state: 'masked', maskKind, options }));
    expect(await decideOn('users.email', 'date_of_birth')).toBe('mask_does_not_fit');
    expect(await decideOn('users.email', 'secret')).toBe('mask_does_not_fit');
    expect(await decideOn('users.email', 'email', { domain: 'x' })).toBe('mask_options_refused');
    expect(await stored('users.email')).toMatchObject({ state: 'needs_review' });
    // Options of another state say nothing, so they aren't stored.
    await decide('users.status', { state: 'left_out', options: { note: 'x' } });
    expect(await asAdmin("SELECT FROM column_rules WHERE options <> '{}'")).toEqual([]);
  });

  it('stores what fits a column and what is proposed (FR-COL-08)', async () => {
    const jsonPaths = [{ path: '$.mail', kind: 'email' as const }];
    const json = { ...column('x').type, family: 'json' as const, base: 'jsonb' };
    await read(
      table('users', [
        { ...email, examples: { email: 'nadia@example.com' } },
        column('profile', {
          type: json,
          suggestion: { kind: 'json', confidence: 80, reason: 'JSON with 1 path' },
          jsonPaths,
        }),
        column('computed', { generated: true }),
      ]),
    );
    const rows = await asAdmin<{ name: string; masks: string[] }>(
      `SELECT column_name AS name, masks, proposed_mask AS proposal, json_paths AS paths,
              examples
       FROM source_columns WHERE gone_at IS NULL ORDER BY column_name`,
    );
    expect(rows).toEqual([
      { name: 'computed', masks: [], proposal: null, paths: null, examples: {} },
      {
        name: 'email',
        masks: expect.arrayContaining(['email', 'blank']) as string[],
        proposal: { kind: 'email', options: {} },
        paths: null,
        examples: { email: 'nadia@example.com' },
      },
      {
        name: 'profile',
        masks: ['json', 'blank'],
        proposal: { kind: 'json', options: {} },
        paths: jsonPaths,
        examples: {},
      },
    ]);
  });

  it('writes who decided what, and can undo it', async () => {
    const { id } = await stored('users.email');
    expect(await codeOf(undoColumnDecision(api, by(), id))).toBe('nothing_to_undo');
    await decide('users.email', { state: 'masked', maskKind: 'email', options: { basedOn: 'id' } });
    await decide('users.email', { state: 'kept', reason: 'invented addresses' });
    await undoColumnDecision(api, by(), id);
    expect(await stored('users.email')).toMatchObject({ state: 'masked' });
    const [rule] = await asAdmin(
      'SELECT mask_kind, options, reason FROM column_rules WHERE column_id = $1',
      [id],
    );
    expect(rule).toEqual({ mask_kind: 'email', options: { basedOn: 'id' }, reason: null });

    const entries = await asAdmin(
      "SELECT person_id, action, details -> 'to' ->> 'reason' AS reason FROM history WHERE details ? 'column_id' ORDER BY id",
    );
    expect(entries).toEqual([
      { person_id: personId, action: 'column.masked', reason: null },
      { person_id: personId, action: 'column.kept', reason: 'invented addresses' },
      { person_id: personId, action: 'column.masked', reason: null },
    ]);
  });
});
