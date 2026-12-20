import { readdirSync, readFileSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CANARIES,
  NOT_SEARCHABLE,
  canariesFor,
  failureCode,
  searchDatabase,
  searchText,
  startPostgres,
  startSampleSource,
  testedMajors,
  withClient,
} from '../src/index.ts';
import type { SampleSource, TestPostgres } from '../src/index.ts';

const SCRIPTS = new URL('../sample-source/', import.meta.url);

it('lists exactly the canaries written in the scripts', () => {
  const scripts = readdirSync(SCRIPTS)
    .filter((name) => name.endsWith('.sql'))
    .map((name) => readFileSync(new URL(name, SCRIPTS), 'utf8'))
    .join('\n');
  const written = new Set(scripts.match(/CANARY-[a-z-]+-\d{4}/g));
  const listed = CANARIES.filter(({ kind }) => kind === 'text').map(({ id }) => id);
  expect([...written].sort()).toEqual(listed.sort());
  for (const { forms } of CANARIES.filter(({ kind }) => kind === 'exact')) {
    expect(
      forms.some((form) => scripts.includes(form)) || SPELLED_BY_POSTGRES.has(forms[0] ?? ''),
      forms[0],
    ).toBe(true);
  }
});

/** x'CA7A5731' is printed in binary. */
const SPELLED_BY_POSTGRES = new Set(['11001010011110100101011100110001']);

describe.each(testedMajors())('the sample source on PostgreSQL %i', (major) => {
  let source: SampleSource;

  beforeAll(async () => {
    source = await startSampleSource(major);
  });
  afterAll(async () => {
    await source.stop();
  });

  it('holds every canary in its place, and the search finds each one', async () => {
    const findings = await withClient(source.adminUrl, (admin) => searchDatabase(admin));
    const found = new Set(findings.map(({ canary, place }) => `${canary} in ${place}`));
    const missing = canariesFor(major)
      .map(({ id, place }) => `${id} in ${place}`)
      .filter((text) => !found.has(text));
    expect(missing).toEqual([]);
  });

  it('has a canary in every column of the type tables, or a written reason', async () => {
    const { rows } = await withClient(source.adminUrl, (admin) =>
      admin.query<{ place: string }>(
        `SELECT table_schema || '.' || table_name || '.' || column_name AS place
         FROM information_schema.columns
         WHERE table_schema = 'types' AND column_name ~ '^[acm]_'`,
      ),
    );
    const covered = new Set([
      ...CANARIES.map(({ place }) => place),
      ...Object.keys(NOT_SEARCHABLE),
      // Both hold the enum label, which is listed under pg_enum. `calm` isn't a canary.
      'types.scalars.c_enum',
      'types.arrays.a_enum',
      'types.mandatory.m_enum',
    ]);
    expect(rows.length).toBeGreaterThan(60);
    expect(rows.map(({ place }) => place).filter((place) => !covered.has(place))).toEqual([]);
  });

  it('has only valid links', async () => {
    const { rows } = await withClient(source.adminUrl, (admin) =>
      admin.query(`SELECT conname FROM pg_constraint WHERE NOT convalidated`),
    );
    expect(rows).toEqual([]);
  });

  it('gives Decoyline an account that reads everything and changes nothing', async () => {
    await withClient(source.readerUrl, async (reader) => {
      await reader.query('SET row_security = off'); // fails if rows would be hidden (BR-02)
      for (const table of ['crm.customers', 'sales.orders', 'types.scalars', 'objects.tickets']) {
        const { rows } = await reader.query<{ n: number }>(COUNT[table] ?? '');
        expect(rows[0]?.n, table).toBeGreaterThan(0);
      }
      for (const change of [
        "INSERT INTO sales.countries VALUES ('XX', 'x')",
        "UPDATE crm.customers SET note = 'x'",
        'DELETE FROM crm.sign_ins',
        'TRUNCATE crm.sign_ins',
        'CREATE TABLE public.x (id integer)',
        'CREATE SCHEMA x',
        'CREATE ROLE x',
        'CREATE DATABASE x',
        "SELECT nextval('objects.ticket_seq')",
        "COPY crm.teams TO PROGRAM 'true'",
      ]) {
        expect(await failureCode(reader.query(change)), change).toBe('42501');
      }
    });
  });
});

const COUNT: Record<string, string> = {
  'crm.customers': 'SELECT count(*)::integer AS n FROM crm.customers',
  'sales.orders': 'SELECT count(*)::integer AS n FROM sales.orders',
  'types.scalars': 'SELECT count(*)::integer AS n FROM types.scalars',
  'objects.tickets': 'SELECT count(*)::integer AS n FROM objects.tickets',
};

describe('the search on a clean server', () => {
  let server: TestPostgres;

  beforeAll(async () => {
    server = await startPostgres();
  });
  afterAll(async () => {
    await server.stop();
  });

  it('finds nothing, then exactly the one value planted', async () => {
    await withClient(server.adminUrl, async (admin) => {
      await admin.query('CREATE TABLE notes (id integer, body jsonb)');
      await admin.query(
        `INSERT INTO notes SELECT i, '{"a": "plain"}' FROM generate_series(1, 2000) i`,
      );
      expect(await searchDatabase(admin)).toEqual([]);

      await admin.query(
        `UPDATE notes SET body = '{"a": ["sent to canary-customer-EMAIL-0002@example.com"]}' WHERE id = 1999`,
      );
      expect(await searchDatabase(admin)).toEqual([
        { canary: 'CANARY-customer-email-0002', place: 'public.notes.body' },
      ]);
    });
  });

  it("finds a value that reached the server's log", async () => {
    expect(searchText(await server.logs(), 'server log')).toEqual([]);
    await withClient(server.adminUrl, (admin) =>
      failureCode(admin.query("SELECT 'CANARY-text-0110'::integer")),
    );
    expect(searchText(await server.logs(), 'server log')).toEqual([
      { canary: 'CANARY-text-0110', place: 'server log' },
    ]);
  });

  it('stops when the account can not read everything', async () => {
    await withClient(server.adminUrl, (admin) =>
      admin.query("CREATE ROLE limited LOGIN PASSWORD 'x'"),
    );
    const url = new URL(server.adminUrl);
    url.username = 'limited';
    url.password = 'x';
    expect(await failureCode(withClient(url.toString(), (c) => searchDatabase(c)))).toBe('42501');
  });
});
