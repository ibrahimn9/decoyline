import { startPostgres, testedMajors, urlFor, withClient } from '@decoyline/testing';
import type { TestPostgres } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { keepAll } from './slice-support.ts';
import { addressOf } from './support.ts';
import type { ColumnRule } from '../src/mask/index.ts';
import { columnId, makePlan } from '../src/plan/index.ts';
import type { Plan } from '../src/plan/index.ts';
import { readStructure, withSource } from '../src/structure/index.ts';

type Decision = 'leave_out' | [kind: string, options?: Record<string, unknown>];

describe.each(testedMajors())('what a plan says about masks on PostgreSQL %i', (major) => {
  let server: TestPostgres;

  beforeAll(async () => {
    server = await startPostgres({ major });
    await withClient(server.adminUrl, (admin) =>
      admin.query(`
        CREATE ROLE reader LOGIN PASSWORD 'x';
        GRANT pg_read_all_data TO reader;
        CREATE EXTENSION citext;

        CREATE DOMAIN short_email AS text CHECK (VALUE LIKE '%@%' AND length(VALUE) < 30);
        CREATE DOMAIN french_phone AS text CHECK (VALUE ~ '^0[1-9][0-9]{8}$');
        CREATE TYPE contact AS (label text);
        CREATE FUNCTION own_rule(text) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 IS NULL';

        CREATE TABLE people (
          id integer PRIMARY KEY,
          email citext UNIQUE,
          phone varchar(20) UNIQUE,
          mobile french_phone,
          ip inet,
          name text CHECK (name ~ '^[A-Z]'),
          code varchar(8) NOT NULL CHECK (code <> ''),
          checked text CHECK (own_rule(checked)),
          short short_email,
          age integer CHECK (age BETWEEN 18 AND 120),
          born date CHECK (born > '1900-01-01'),
          contact contact NOT NULL,
          day date NOT NULL UNIQUE,
          UNIQUE (name, ip)
        );
        CREATE TABLE letters (
          number bigint PRIMARY KEY,
          person_id bigint NOT NULL REFERENCES people,
          to_email citext REFERENCES people (email),
          sent date,
          CONSTRAINT sent_later CHECK (number > 0 OR sent IS NULL)
        );
        CREATE TABLE visits (person_id integer REFERENCES people, at date);
        CREATE TABLE old_ids (id integer PRIMARY KEY, person_id integer REFERENCES people);
        CREATE TABLE shelves (id smallint PRIMARY KEY);
        CREATE TABLE books (id integer PRIMARY KEY, shelf_id smallint REFERENCES shelves);
        CREATE TABLE months (id integer, day date, PRIMARY KEY (id, day)) PARTITION BY RANGE (day);
        CREATE TABLE months_all PARTITION OF months DEFAULT;

        INSERT INTO people
        SELECT i, 'p' || i || '@shop.example', '06 12 34 56 ' || i, '0612345678', '10.0.0.1',
               'Person ' || i, 'c' || i, NULL, NULL, 20 + i, '1980-01-01', '(x)'::contact, date '2000-01-01' + i
        FROM generate_series(10, 99) i;
        INSERT INTO letters SELECT i, i, 'P' || i || '@shop.example', now() FROM generate_series(10, 99) i;
        INSERT INTO old_ids VALUES (-1, 10), (5, 11);
      `),
    );
  });
  afterAll(async () => {
    await server.stop();
  });

  /** Plans with everything Kept, except for these decisions. */
  async function plan(
    decisions: Record<string, Decision>,
    language: 'en' | 'fr' = 'en',
  ): Promise<Plan> {
    const address = addressOf(urlFor(server.adminUrl, { user: 'reader', password: 'x' }));
    return withSource(address, async (session) => {
      const structure = await readStructure(session);
      const columns = keepAll(structure, ['people.contact']);
      for (const [label, decision] of Object.entries(decisions)) {
        const [tableName = '', name = ''] = label.split('.');
        const table = structure.tables.find((one) => one.name === tableName);
        const forType = table?.columns.find((one) => one.name === name)?.typeName;
        if (forType === undefined) throw new Error(`no column ${label}`);
        const rule: ColumnRule =
          decision === 'leave_out'
            ? { state: 'left_out', maskKind: null, options: {}, forType }
            : { state: 'masked', maskKind: decision[0], options: decision[1] ?? {}, forType };
        columns.set(columnId('public', tableName, name), rule);
      }
      const root = { schema: 'public', name: 'people' };
      return makePlan(
        session,
        { root, share: 100, alwaysInclude: [], links: [], objects: new Map(), columns },
        { maskKey: Buffer.alloc(32, 7), settings: { language, country: 'FR' } },
      );
    });
  }

  const shown = (notes: Plan['problems']) =>
    notes.map(({ code, message }) => `${code}: ${message}`).sort();

  it('accepts masks that work, also in joined columns', async () => {
    const result = await plan({
      'people.id': ['identifier'],
      'letters.person_id': ['identifier'],
      'visits.person_id': ['identifier'],
      'old_ids.person_id': ['identifier'],
      'people.email': ['email'],
      'letters.to_email': ['email'],
      'letters.number': ['identifier'],
      'letters.sent': ['date'],
      'visits.at': ['date', { basedOn: 'person_id' }],
      'people.phone': ['phone', { format: 'undialable' }],
      'people.mobile': ['phone'],
      'people.name': ['name', { basedOn: 'id' }],
      'people.ip': ['ip', { version: 6 }],
      'people.code': ['identifier'],
      'people.age': ['amount'],
      'people.born': ['date_of_birth'],
    });
    expect(shown(result.problems)).toEqual([]);
    expect(shown(result.warnings)).toEqual([
      'check_not_tried: public.letters: the check sent_later is about several columns, so it wasn’t tried. The refresh fails if a row breaks it.',
      'must_be_empty: public.people.contact can only be left out, but may not be empty. The copy allows it to be empty.',
      'no_primary_key: public.visits has no primary key. Its rows are found by their place, which holds for one refresh only.',
    ]);
  });

  it('wants one decision for columns joined by links (FR-MSK-04)', async () => {
    const half = await plan({ 'people.id': ['identifier'] });
    expect(shown(half.problems)).toEqual([
      'link_masked_differently: public.letters.person_id, public.old_ids.person_id, public.people.id, public.visits.person_id are joined by links, so they need the same decision: all kept, or all with the same fake.',
    ]);
    const text = await plan({ 'people.email': ['free_text'], 'letters.to_email': ['free_text'] });
    expect(shown(text.problems)).toContainEqual(
      expect.stringMatching(/^link_masked_differently: .* choose "identifier", or keep them/),
    );
    // There is no identifier for a type this small, so that isn't the advice.
    const small = await plan({ 'shelves.id': ['amount'], 'books.shelf_id': ['amount'] });
    expect(shown(small.problems)).toContainEqual(
      expect.stringMatching(/^link_masked_differently: .* so they can only be kept\.$/),
    );
    const about: Decision = ['email', { basedOn: 'phone' }];
    const person = await plan({ 'people.email': about, 'letters.to_email': ['email'] });
    expect(shown(person.problems)[0]).toMatch(/^link_masked_differently/);
  });

  it('refuses fakes the column can’t hold (FR-MSK-05)', async () => {
    const result = await plan({
      'people.age': ['email'],
      'people.code': ['email'],
      'people.mobile': ['secret'],
      'people.name': ['name', { middle: true }],
      'visits.at': ['date'],
      'letters.sent': ['date', { basedOn: 'nothing' }],
    });
    expect(shown(result.problems)).toEqual([
      "based_on_unusable: public.letters.sent is based on a column of public.letters that can't be used for it.",
      'based_on_unusable: public.visits.at: public.visits has no primary key. Say which column the dates go with.',
      "mask_does_not_fit: public.people.age is integer, which can't hold this kind of fake. Choose another one.",
      'mask_does_not_fit: public.people.code holds 8 characters, and this kind of fake needs 20. Choose another one.',
      'mask_does_not_fit: public.people.mobile: There is no such kind of fake.',
      'mask_does_not_fit: public.people.name: This kind of fake has an option it doesn’t know.',
    ]);
  });

  it('counts whether there are enough different fakes (FR-MSK-03)', async () => {
    const result = await plan({
      'people.phone': ['phone'],
      'people.name': ['name', { part: 'first' }],
    });
    expect(shown(result.problems)).toEqual([
      'may_repeat: public.people.phone must not repeat, and this kind of fake has too few different values for 90 rows. Choose the format that can’t be dialled.',
    ]);
    expect(shown(result.warnings)).toContainEqual(
      expect.stringMatching(/^may_repeat: public\.people\.name must not repeat together/),
    );
  });

  it('tries fakes on the rules of the database, and blanks too (BR-13)', async () => {
    const result = await plan({
      'people.short': ['email'],
      'people.name': ['identifier'],
      'people.code': 'leave_out',
      'people.checked': ['free_text'],
    });
    expect(shown(result.problems)).toEqual([
      'check_fails: public.people.code: A blank would break the check people_code_check. Choose another kind, or keep it.',
      'check_fails: public.people.name: Some fakes would break the check people_name_check. Choose another kind, or keep it.',
      'check_fails: public.people.short: Some fakes would break the type public.short_email. Choose another kind, or keep it.',
    ]);
    expect(shown(result.warnings)).toContain(
      'check_not_tried: public.people: the check people_checked_check calls a function we don’t run, so it wasn’t tried. The refresh fails if a row breaks it.',
    );
  });

  it('notices that a list of names doesn’t suit a check', async () => {
    // The check wants A to Z, and French has Élodie.
    const french = await plan({ 'people.name': ['name'] }, 'fr');
    expect(french.problems.map(({ code }) => code)).toEqual(['check_fails']);
  });

  it('finds keys outside the range that can be remapped', async () => {
    const result = await plan({ 'old_ids.id': ['identifier'] });
    expect(shown(result.problems)).toEqual([
      "key_out_of_range: public.old_ids.id has numbers below 0 or above 1,073,741,823, which can't be remapped. Keep it, with every column linked to it.",
    ]);
  });

  it('warns that a fake may have no partition', async () => {
    const result = await plan({ 'months.day': ['date_of_birth'] });
    expect(result.warnings.map(({ code }) => code)).toContain('may_have_no_partition');
  });

  it('says when a left-out column has no blank (BR-12)', async () => {
    const result = await plan({ 'people.day': 'leave_out' });
    expect(shown(result.problems)).toEqual([
      "no_blank: public.people.day can't be empty and has no blank: keep it or mask it.",
    ]);
  });
});
