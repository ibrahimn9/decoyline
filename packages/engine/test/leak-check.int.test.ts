import { readFile } from 'node:fs/promises';

import {
  startCopiesServer,
  startSampleSource,
  testedMajors,
  urlFor,
  withClient,
} from '@decoyline/testing';
import type { SampleSource, TestCopies } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { openCopyOf, refreshFrom } from './refresh-support.ts';
import type { RefreshOptions } from './refresh-support.ts';
import { addressOf } from './support.ts';
import type { ColumnRule } from '../src/mask/index.ts';
import { CopiesServer } from '../src/master/server.ts';
import { columnId } from '../src/plan/index.ts';

const MASKS: Record<string, [string, Record<string, unknown>?]> = {
  id: ['identifier'],
  invited: ['identifier'],
  name: ['name'],
  email: ['email'],
  phone: ['phone'],
  card: ['card'],
  iban: ['iban'],
  ip: ['ip'],
  home: ['address'],
  company: ['company'],
  code: ['identifier'],
  uid: ['identifier'],
  site: ['url'],
  story: ['free_text'],
  profile: [
    'json',
    { paths: { '$.contact.mail': { do: 'mask', kind: 'email' }, '$.plan': { do: 'keep' } } },
  ],
  short: ['identifier'],
};

describe.each(testedMajors())('the leak check on PostgreSQL %i (ADR-010)', (major) => {
  let source: SampleSource;
  let copies: TestCopies;
  let server: CopiesServer;

  beforeAll(async () => {
    [source, copies] = await Promise.all([startSampleSource(major), startCopiesServer(major)]);
    server = await CopiesServer.open(copies.workerUrl);
    const sql = await readFile(new URL('fixtures/leaks.sql', import.meta.url), 'utf8');
    await withClient(source.adminUrl, (admin) => admin.query('CREATE DATABASE leaks'));
    await withClient(urlFor(source.adminUrl, { database: 'leaks' }), (admin) => admin.query(sql));
  });
  afterAll(async () => {
    await server.close();
    await Promise.all([source.stop(), copies.stop()]);
  });

  /** `tables` are kept, people are masked, `left_out` is left out and the rest is not there. */
  const refresh = (
    tables: readonly string[],
    more: Partial<ColumnRule> = {},
    options: Partial<RefreshOptions> = {},
  ) =>
    refreshFrom({ ...addressOf(source.readerUrl), database: 'leaks' }, server, {
      rules: {
        root: { schema: 'public', name: 'people' },
        share: 100,
        alwaysInclude: [],
        links: [],
      },
      decide: (found) =>
        new Map(
          found.tables.flatMap(({ schema, name: table, columns }) =>
            columns.flatMap(({ name, typeName }): [string, ColumnRule][] => {
              const id = columnId(schema, table, name);
              const [maskKind = null, masks = {}] =
                table === 'people'
                  ? (MASKS[name] ?? [])
                  : name === 'person_id'
                    ? ['identifier']
                    : [];
              if (maskKind !== null) {
                return [[id, { state: 'masked', maskKind, options: masks, forType: typeName }]];
              }
              if (name !== 'id' && !tables.includes(table)) return [];
              return [
                [id, { state: 'kept', maskKind: null, options: {}, forType: typeName, ...more }],
              ];
            }),
          ),
        ),
      ...options,
    });

  it('passes when nothing is left, and says what it looked at', async () => {
    const { report, size, master } = await refresh(['harmless']);
    expect(report.findings).toEqual([]);
    expect(report.passed).toBe(true);
    expect(size).toBeGreaterThan(1_000_000);
    // Hidden rows would not have been checked, so this rule comes back only after the check.
    const opened = await withClient(await openCopyOf(copies, master), (admin) =>
      admin.query(`SELECT relforcerowsecurity AS forced, (SELECT count(*)::integer FROM harmless) AS rows,
                     (SELECT count(*)::integer FROM people_by_name) > 0 AS filled
                   FROM pg_class WHERE relname = 'harmless'`),
    );
    expect(opened.rows).toEqual([{ forced: true, rows: 400, filled: true }]);
    // 99 codes such as c7, and `ok` 400 times: they would match everywhere (BR-37).
    expect(report.originals).toMatchObject({ short: 499 });
    expect(report.originals.searched).toBeGreaterThan(4_000);
    expect(report.limits).toContain('Treat copies as private.');
  });

  it('finds each planted original, in every type of column (FR-CHK-02)', async () => {
    // With a reason, so that only the originals themselves can give them away.
    const { report, size, master } = await refresh(['copied_to'], { explained: true });
    expect(report.passed).toBe(false);
    expect(size).toBe(0);
    const places = report.findings.filter(({ kind }) => kind === 'original');
    expect(places.map(({ place }) => place.replace('public.copied_to.', '')).sort()).toEqual(
      [
        'card_dashes',
        'code_word',
        'company_words',
        'home_part',
        'iban_spaces',
        'in_array',
        'in_bytes',
        'in_char',
        'in_citext',
        'in_domain',
        'in_hstore',
        'in_json',
        'in_key',
        'in_link',
        'in_list',
        'in_range',
        'in_text',
        'in_varchar',
        'in_words',
        'in_xml',
        'ip_port',
        'name_turned',
        'phone_bare',
        'phone_home',
        'story_part',
        'uid_text',
      ].sort(),
    );
    expect(report.findings).toHaveLength(places.length);
    expect(JSON.stringify(report)).not.toMatch(/person7|CUST-7|Family7|Harbour|9911/i);
    // FR-CHK-05: the master is gone.
    const names = await withClient(copies.adminUrl, (admin) =>
      admin.query('SELECT FROM pg_database WHERE datname = $1', [master]),
    );
    expect(names.rows).toEqual([]);
  });

  it('finds familiar patterns in kept columns without a reason (FR-CHK-03)', async () => {
    const { report } = await refresh(['copied_to']);
    const patterns = report.findings.filter(({ kind }) => kind === 'pattern');
    expect(patterns.map(({ place }) => place)).toEqual(
      expect.arrayContaining(['public.copied_to.in_text', 'public.copied_to.in_json']),
    );
  });

  it('lets a person allow names in a column, and nothing else (BR-39)', async () => {
    const { report } = await refresh(['copied_to'], { explained: true, allowsNames: true });
    expect(
      report.allowed.map(({ place }) => place.replace('public.copied_to.', '')).sort(),
    ).toEqual(['company_words', 'home_part', 'in_list', 'name_turned']);
    expect(report.findings.map(({ place }) => place)).toContain('public.copied_to.in_text');
  });

  it('finds what went wrong in the master itself (C3 to C6)', async () => {
    const { report } = await refresh(
      [],
      {},
      {
        at: async (step, master) => {
          if (step !== 'check') return;
          // As a fault in our own code would leave it.
          await withClient(urlFor(copies.adminUrl, { database: master }), (admin) =>
            admin.query(`
            UPDATE left_out SET secret = 's' WHERE id = 1;
            UPDATE left_out SET needed = 'n2' WHERE id = 2;
            UPDATE left_out SET one_each = 'o3' WHERE id = 3;
            UPDATE left_out SET size = 4 WHERE id = 4;
            UPDATE left_out SET born = '2001-01-01' WHERE id = 5;
            UPDATE left_out SET token = gen_random_uuid() WHERE id = 6;
            UPDATE left_out SET flag = true WHERE id = 7;
            ALTER TABLE left_out DROP CONSTRAINT left_out_person_id_fkey;
            ALTER TABLE left_out ADD FOREIGN KEY (person_id) REFERENCES people NOT VALID;
            DELETE FROM harmless WHERE id = 1;
            COMMENT ON TABLE people IS 'written by somebody';
            ALTER TABLE people ALTER COLUMN site SET DEFAULT 'person7@shop.test';
            CREATE TABLE extra (id integer);
            CREATE FOREIGN DATA WRAPPER outside;
            SELECT lo_create(0);
            UPDATE people SET story = 'They called on day 9 about a parcel' WHERE code = 'x' OR
              ctid = (SELECT min(ctid) FROM people);
          `),
          );
        },
      },
    );
    const found = report.findings.map(({ kind, place }) => `${kind} ${place}`).sort();
    expect(found).toEqual([
      // Twice: it looks like an email, and it is an original.
      'definition default public.people.site',
      'definition default public.people.site',
      'link public.left_out',
      'not_empty public.left_out.born',
      'not_empty public.left_out.flag',
      'not_empty public.left_out.needed',
      'not_empty public.left_out.one_each',
      'not_empty public.left_out.secret',
      'not_empty public.left_out.size',
      'not_empty public.left_out.token',
      expect.stringMatching(/^object \d+$/) as string,
      'object outside',
      'object pg_class',
      'object public.extra',
      'original public.people.story',
      'rows public.harmless',
    ]);
  });

  it('stops when there are too many originals to remember', async () => {
    await expect(refresh([], {}, { fingerprints: 100 })).rejects.toThrow('more than 100 originals');
  });
});
