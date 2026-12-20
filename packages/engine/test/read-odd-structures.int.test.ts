import { startPostgres, testedMajors, urlFor, withClient } from '@decoyline/testing';
import type { TestPostgres } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readStructure, withSource } from '../src/structure/index.ts';
import type { Structure } from '../src/structure/index.ts';
import { addressOf } from './support.ts';

describe.each(testedMajors())('unusual structures on PostgreSQL %i', (major) => {
  let server: TestPostgres;
  let structure: Structure;

  beforeAll(async () => {
    server = await startPostgres({ major });
    await withClient(server.adminUrl, (admin) =>
      admin.query(`
        CREATE ROLE reader LOGIN PASSWORD 'x';
        GRANT pg_read_all_data TO reader;

        CREATE TABLE parents (id integer PRIMARY KEY, code text UNIQUE);
        CREATE UNIQUE INDEX ON parents (id, code);
        CREATE TABLE unchecked (id integer, parent_id integer);
        INSERT INTO unchecked VALUES (1, 404);
        ALTER TABLE unchecked ADD CONSTRAINT to_parent
          FOREIGN KEY (parent_id) REFERENCES parents NOT VALID;

        CREATE TABLE events (id integer, day date, parent_id integer) PARTITION BY RANGE (day);
        CREATE TABLE events_old PARTITION OF events FOR VALUES FROM (MINVALUE) TO ('2025-01-01');
        CREATE TABLE events_new PARTITION OF events FOR VALUES FROM ('2025-01-01') TO (MAXVALUE);
        ALTER TABLE events_old ADD FOREIGN KEY (parent_id) REFERENCES parents;

        CREATE TABLE partly_indexed (parent_id integer REFERENCES parents, note text);
        CREATE INDEX ON partly_indexed (parent_id) WHERE note IS NOT NULL;
        CREATE INDEX ON partly_indexed (note, parent_id);

        CREATE TABLE pairs (a integer, b integer, PRIMARY KEY (a, b));
        CREATE TABLE whole_match (a integer, b integer NOT NULL,
          FOREIGN KEY (a, b) REFERENCES pairs MATCH FULL);
        CREATE TABLE part_match (a integer, b integer NOT NULL, FOREIGN KEY (a, b) REFERENCES pairs);

        CREATE TABLE indexed (a integer, b text, c integer, list text[]);
        CREATE INDEX ON indexed (a, b) INCLUDE (c);
        CREATE INDEX ON indexed (lower(b), a);
        CREATE INDEX ON indexed (c, lower(b), a);
        CREATE INDEX ON indexed (b) WHERE a > 0;
        CREATE INDEX ON indexed USING brin (a);
        CREATE INDEX ON indexed USING gin (list);

        CREATE TABLE twice (parent_id integer REFERENCES parents);
        ALTER TABLE twice ADD FOREIGN KEY (parent_id) REFERENCES parents NOT VALID;

        CREATE TABLE dropped (a integer, b integer PRIMARY KEY, c integer REFERENCES parents);
        ALTER TABLE dropped DROP COLUMN a;

        CREATE TYPE bare;
        CREATE FUNCTION bare_in(cstring) RETURNS bare LANGUAGE internal IMMUTABLE STRICT AS 'textin';
        CREATE FUNCTION bare_out(bare) RETURNS cstring LANGUAGE internal IMMUTABLE STRICT AS 'textout';
        CREATE TYPE bare (INPUT = bare_in, OUTPUT = bare_out);
        CREATE TABLE own_types (made_up bare, made_up_list bare[]);

        CREATE TABLE no_columns ();

        CREATE FUNCTION own_rule(text) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true';
        CREATE DOMAIN code AS varchar(12);
        CREATE DOMAIN short_code AS code;
        CREATE TABLE unrepeated (gone integer, a text CHECK (a <> ''), b text CHECK (own_rule(b)),
          c text, d text, e short_code, f code[], CHECK (a <> b));
        ALTER TABLE unrepeated DROP COLUMN gone;
        CREATE UNIQUE INDEX one ON unrepeated (lower(a)) INCLUDE (d);
        CREATE UNIQUE INDEX two ON unrepeated (b) WHERE c IS NULL;
        CREATE INDEX three ON unrepeated (c);
      `),
    );
    structure = await withSource(
      addressOf(urlFor(server.adminUrl, { user: 'reader', password: 'x' })),
      readStructure,
    );
  });
  afterAll(async () => {
    await server.stop();
  });

  const linksOf = (name: string) =>
    structure.links
      .filter(({ child }) => child.name === name)
      .map(({ childColumns, parent, indexed }) => ({ childColumns, parent: parent.name, indexed }));

  it('lists what each index can find by', () => {
    const indexes = (name: string) => structure.tables.find((t) => t.name === name)?.indexes;
    expect(indexes('indexed')).toEqual([['a', 'b'], ['c']]);
    expect(indexes('twice')).toEqual([]);
  });

  it('finds what must not repeat behind expressions and conditions', () => {
    const table = structure.tables.find(({ name }) => name === 'unrepeated');
    expect(table?.uniqueSets).toEqual([['a'], ['b', 'c']]);
    expect(table?.columns.slice(-2).map(({ type }) => type.modifier)).toEqual([16, 16]);
  });

  it('lists checks, without the text of those that call someone’s function', () => {
    const checks = structure.checks.filter(({ table }) => table === 'unrepeated');
    const at = { schema: 'public', table: 'unrepeated' };
    expect(checks).toEqual([
      { ...at, columns: ['a'], name: 'unrepeated_a_check', expression: "(a <> ''::text)" },
      { ...at, columns: ['b'], name: 'unrepeated_b_check', expression: null },
      { ...at, columns: ['a', 'b'], name: 'unrepeated_check', expression: '(a <> b)' },
    ]);
  });

  it('lists a link the source does not check', () => {
    expect(linksOf('unchecked')).toHaveLength(1);
    expect(structure.notCopied).toContainEqual({
      kind: 'foreign key',
      name: 'to_parent on public.unchecked',
      reason: "the source doesn't check it, so its rows may point nowhere",
    });
  });

  it('gives a link of one partition to the whole table', () => {
    expect(linksOf('events')).toEqual([
      { childColumns: ['parent_id'], parent: 'parents', indexed: false },
    ]);
    expect(linksOf('events_old')).toEqual([]);
  });

  it('knows which links PostgreSQL guarantees, and which can be emptied', () => {
    const flags = (name: string) =>
      structure.links
        .filter(({ child }) => child.name === name)
        .map(({ enforced, nullable }) => ({ enforced, nullable }));
    expect(flags('unchecked')).toEqual([{ enforced: false, nullable: true }]);
    expect(flags('events')).toEqual([{ enforced: false, nullable: true }]);
    expect(flags('twice')).toEqual([{ enforced: true, nullable: true }]);
    expect(flags('part_match')).toEqual([{ enforced: true, nullable: true }]);
    expect(flags('whole_match')).toEqual([{ enforced: true, nullable: false }]);
  });

  it('does not count an index that cannot find every child row', () => {
    expect(linksOf('partly_indexed')).toEqual([
      { childColumns: ['parent_id'], parent: 'parents', indexed: false },
    ]);
  });

  it('ignores dropped columns and accepts a table without columns', () => {
    const columns = (name: string) =>
      structure.tables.find((table) => table.name === name)?.columns.map((column) => column.name);
    expect(columns('dropped')).toEqual(['b', 'c']);
    expect(linksOf('dropped')).toEqual([
      { childColumns: ['c'], parent: 'parents', indexed: false },
    ]);
    expect(columns('no_columns')).toEqual([]);
  });

  it('marks a column of only one unique index as unique, not one of a pair', () => {
    const parents = structure.tables.find(({ name }) => name === 'parents');
    expect(parents?.columns.map(({ name, unique }) => [name, unique])).toEqual([
      ['id', true],
      ['code', true],
    ]);
    expect(structure.tables.find(({ name }) => name === 'events')?.columns[0]?.unique).toBe(false);
  });

  it('calls a made-up type unknown, alone and in an array (FR-COL-03)', () => {
    const own = structure.tables.find(({ name }) => name === 'own_types');
    expect(own?.columns.map(({ type }) => type.problem)).toEqual(['unknown type', 'unknown type']);
  });
});
