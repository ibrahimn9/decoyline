import {
  CANARIES,
  searchText,
  startSampleSource,
  testedMajors,
  withClient,
} from '@decoyline/testing';
import type { SampleSource } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { discover } from '../src/discover.ts';
import type { Discovery } from '../src/discover.ts';
import { readStructure, sampleColumn, withSource } from '../src/structure/index.ts';
import type { SourceSession, Table } from '../src/structure/index.ts';
import { addressOf } from './support.ts';

const options = { fingerprintKey: Buffer.alloc(32, 7), today: '2026-12-20' };

describe.each(testedMajors())('discover on PostgreSQL %i (LLD 2 §4, §5)', (major) => {
  let source: SampleSource;
  let found: Discovery;

  beforeAll(async () => {
    source = await startSampleSource(major);
    found = await withSource(addressOf(source.readerUrl), (session) => discover(session, options));
  });
  afterAll(async () => {
    await source.stop();
  });

  const suggestion = (schema: string, table: string, column: string) =>
    found.tables
      .find((t) => t.schema === schema && t.name === table)
      ?.columns.find((c) => c.name === column)?.suggestion;

  it('recognises the personal columns of the shop', () => {
    const expected = {
      id: 'identifier',
      full_name: 'name',
      email: 'email',
      phone: 'phone',
      birth_date: 'date_of_birth',
      iban: 'iban',
      card_number: 'card',
      last_ip: 'ip',
      referred_by: 'identifier',
      profile: 'json',
      note: 'free_text',
    };
    for (const [column, kind] of Object.entries(expected)) {
      expect(suggestion('crm', 'customers', column), column).toMatchObject({ kind });
    }
    expect(suggestion('crm', 'customers', 'email')?.confidence).toBe(100);
    expect(suggestion('crm', 'addresses', 'street')).toMatchObject({ kind: 'address' });
  });

  it('reads every type it samples without an error', () => {
    for (const { name, columns } of found.tables) {
      for (const column of columns) {
        expect(column.suggestion.reason, `${name}.${column.name}`).not.toMatch(
          /can’t be read|took too long|may not read/,
        );
      }
    }
  });

  it('asks about every definition that holds a canary (BR-14, ADR-017)', async () => {
    const { definitions } = await withSource(addressOf(source.readerUrl), readStructure);
    const planted = definitions.filter(({ text }) => text.includes('CANARY-'));
    expect(planted.length).toBeGreaterThan(20);
    const names = (list: { kind: string; identity: string }[]) =>
      list.map(({ kind, identity }) => `${kind} ${identity}`).sort();
    expect(names(found.objects)).toEqual(names(planted));
    const kinds = new Set(found.objects.map(({ kind }) => kind));
    expect([...kinds].sort()).toEqual([
      'aggregate',
      'check',
      'default',
      'domain',
      'enum',
      'exclusion',
      'function',
      'generated column',
      'index',
      'materialized view',
      'partition',
      'policy',
      'procedure',
      'rule',
      'statistics',
      'trigger',
      'view',
    ]);
    for (const { reason, fingerprint } of found.objects) {
      expect(reason).toMatch(/looks like .*email addresses/);
      expect(fingerprint).toHaveLength(32);
    }
  });

  it('lists the common paths of JSON, without the rare ones (FR-COL-08, ADR-021)', () => {
    const columns = found.tables.flatMap((table) => table.columns);
    const profile = columns.find(({ name }) => name === 'profile');
    expect(profile?.jsonPaths?.map(({ path }) => path)).toEqual(['$.newsletter', '$.nickname']);
    expect(columns.find(({ name }) => name === 'email')?.jsonPaths).toBeNull();
  });

  it('shows an example of the fakes that fit a column (FR-COL-07)', () => {
    const columns = found.tables.flatMap((table) => table.columns);
    const email = columns.find(({ name }) => name === 'email');
    expect(email?.examples.email).toMatch(/@example\.com$/);
    expect(columns.find(({ name }) => name === 'profile')?.examples).toEqual({});
  });

  it('returns no original value at all (BR-31)', () => {
    expect(CANARIES.length).toBeGreaterThan(100);
    expect(searchText(JSON.stringify(found), 'discovery')).toEqual([]);
  });
});

describe('sampling', () => {
  let source: SampleSource;

  beforeAll(async () => {
    source = await startSampleSource();
    await withClient(source.adminUrl, async (admin) => {
      await admin.query(`
        CREATE SCHEMA sampled;
        CREATE TABLE sampled.large AS
          SELECT i AS id, 'person' || i || '@example.com' AS email, repeat('x', 400) AS filler,
                 CASE WHEN i % 100 = 0 THEN 'rare' END AS sparse, NULL::text AS nothing, '' AS blank
          FROM generate_series(1, 100000) i;
        CREATE TABLE sampled.long AS SELECT repeat('é', 1000000) AS body;
        CREATE TABLE sampled.parent (value text);
        CREATE TABLE sampled.child () INHERITS (sampled.parent);
        INSERT INTO sampled.parent VALUES ('mine');
        INSERT INTO sampled.child VALUES ('not mine');
        CREATE TABLE sampled.guarded (value text);
        INSERT INTO sampled.guarded VALUES ('hidden');
        ALTER TABLE sampled.guarded ENABLE ROW LEVEL SECURITY;
        ALTER ROLE decoyline_reader NOBYPASSRLS;
        ALTER DATABASE shop SET datestyle = 'German, DMY';
        CREATE TABLE sampled.dates (d date, r daterange);
        INSERT INTO sampled.dates VALUES ('1990-12-31', '[1980-01-02,)'), ('infinity', 'empty');
      `);
    });
  });
  afterAll(async () => {
    await source.stop();
  });

  const textColumn = (name: string) => ({
    name,
    typeName: 'text',
    type: {
      family: 'text' as const,
      array: false,
      range: false,
      problem: null,
      base: 'text',
      modifier: -1,
    },
    operatorSchema: 'pg_catalog',
    collation: null,
    nullable: true,
    unique: false,
    generated: false,
  });
  const tableNamed = (name: string, sizeBytes = 8192): Table => ({
    schema: 'sampled',
    name,
    partitioned: false,
    keyColumns: [],
    rowEstimate: 0,
    sizeBytes,
    indexes: [],
    uniqueSets: [],
    longValues: false,
    partitionColumns: [],
    problem: null,
    columns: [],
  });
  const inSource = <T>(work: (session: SourceSession) => Promise<T>) =>
    withSource(addressOf(source.readerUrl), work);

  it('reads at most 1,000 values, from a part of a large table', async () => {
    await inSource(async (session) => {
      const size = 45_000_000;
      const sample = (name: string) =>
        sampleColumn(session, tableNamed('large', size), textColumn(name));
      expect((await sample('email')).values).toHaveLength(1000);
      const sparse = (await sample('sparse')).values.length;
      expect(sparse).toBeGreaterThan(100);
      // All 1,000 would mean the whole table was read.
      expect(sparse).toBeLessThan(700);
      expect((await sample('nothing')).values).toEqual([]);
      expect((await sample('blank')).values).toEqual([]);
    });
  });

  it('measures the size without asking for statistics', async () => {
    const { tables } = await inSource((session) => discover(session, options));
    const large = tables.find(({ name }) => name === 'large');
    expect(large?.sizeBytes).toBeGreaterThan(40_000_000);
    expect(tables.find(({ name }) => name === 'orders')?.sizeBytes).toBeGreaterThan(0);
    expect(large?.columns.find(({ name }) => name === 'email')?.suggestion).toMatchObject({
      kind: 'email',
      confidence: 100,
      reason: expect.stringContaining('1000 of 1000') as string,
    });
  });

  it('gives the whole snapshot back after a column it can’t read', async () => {
    await inSource(async (session) => {
      const refused = await sampleColumn(session, tableNamed('guarded'), textColumn('value'));
      expect(refused).toEqual({
        values: [],
        problem: 'the account may not read it, or row-level security hides rows',
      });
      const own = await sampleColumn(session, tableNamed('parent'), textColumn('value'));
      expect(own.values).toHaveLength(1);
      const { rows } = await session.client.query('SHOW statement_timeout');
      expect(rows).toEqual([{ statement_timeout: '10min' }]);
    });
  });

  it('reads dates the same way whatever the source’s date style is', async () => {
    const { tables } = await inSource((session) => discover(session, options));
    const dates = tables.find(({ name }) => name === 'dates');
    expect(dates?.columns.map(({ suggestion }) => suggestion.reason)).toEqual([
      'Dates or times, with nothing personal in the name',
      'Dates or times, with nothing personal in the name',
    ]);
  });
});
