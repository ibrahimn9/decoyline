import { describe, expect, it } from 'vitest';

import { rewrite } from '../src/master/rewrite.ts';
import type { Rewriting } from '../src/master/rewrite.ts';
import { readStatements, UnreadableSqlError } from '../src/master/statements.ts';
import { nameKey } from '../src/structure/leave-out.ts';
import type { TableChange } from '../src/structure/leave-out.ts';

const NOTHING: Rewriting = {
  leftOut: { tables: new Map(), domains: new Map(), labels: new Map() },
  isGone: () => false,
};

function changed(sql: string, rules: Partial<Rewriting['leftOut']>, gone: string[] = []) {
  const [statement] = readStatements(`${sql};`);
  if (!statement) throw new Error('no statement');
  const result = rewrite(statement, {
    leftOut: { ...NOTHING.leftOut, ...rules },
    isGone: (_, name) => gone.includes(name),
  });
  return result?.replace(/\s+/g, ' ') ?? null;
}

const table = (change: Partial<TableChange>, name = 't') => ({
  tables: new Map([
    [
      nameKey('a', name),
      { columns: new Set(), defaults: new Set(), checks: new Set(), flat: false, ...change },
    ],
  ]) as Rewriting['leftOut']['tables'],
});

describe('taking parts out of a table', () => {
  const sql = `CREATE TABLE a.t (
    id integer DEFAULT nextval('a.s'::regclass) NOT NULL,
    "Odd, ""x""" text DEFAULT 'a,b) NOT NULL'::text CONSTRAINT n NOT NULL,
    c text DEFAULT ('x'::text COLLATE "C") COLLATE "fr-x-icu",
    g text GENERATED ALWAYS AS ((id || 'x'::text)) STORED NOT NULL,
    CONSTRAINT "check" CHECK ((id > 0)),
    CONSTRAINT other CHECK ((c <> ','::text))
)`;

  it('leaves a table alone when nothing changes', () => {
    expect(changed(sql, {})).toBe(sql.replace(/\s+/g, ' '));
    expect(changed(sql, table({}, 'another'))).toBe(sql.replace(/\s+/g, ' '));
  });

  it('takes out defaults and formulas and keeps the rest of the column', () => {
    expect(changed(sql, table({ defaults: new Set(['id', 'Odd, "x"', 'c', 'g']) }))).toBe(
      `CREATE TABLE a.t ( id integer NOT NULL, "Odd, ""x""" text CONSTRAINT n NOT NULL, ` +
        `c text COLLATE "fr-x-icu", g text NOT NULL, CONSTRAINT "check" CHECK ((id > 0)), ` +
        `CONSTRAINT other CHECK ((c <> ','::text)) )`,
    );
  });

  it('takes out checks and columns', () => {
    const result = changed(
      sql,
      table({ checks: new Set(['check', 'other']), columns: new Set(['Odd, "x"', 'c', 'g']) }),
    );
    expect(result).toBe(
      `CREATE TABLE a.t ( id integer DEFAULT nextval('a.s'::regclass) NOT NULL )`,
    );
  });

  it('takes out the named rule of a column that is gone', () => {
    const two = 'CREATE TABLE a.t (\n a text,\n CONSTRAINT n NOT NULL a\n) INHERITS (a.p)';
    expect(changed(two, table({ columns: new Set(['a']) }))).toBe(
      'CREATE TABLE a.t ( ) INHERITS (a.p)',
    );
  });

  it('turns a partitioned table into a plain one', () => {
    const parts = `CREATE TABLE a.t (\n region text NOT NULL\n)\nPARTITION BY LIST (region)`;
    expect(changed(parts, table({ flat: true }))).toBe('CREATE TABLE a.t ( region text NOT NULL )');
    expect(() => changed('CREATE TABLE a.t (b text)', table({ flat: true }))).toThrow(
      UnreadableSqlError,
    );
  });

  it('understands tables made from a type', () => {
    const typed = `CREATE TABLE a.t OF a.y (\n v WITH OPTIONS DEFAULT 'x'::text NOT NULL\n)`;
    expect(changed(typed, table({ defaults: new Set(['v']) }))).toBe(
      'CREATE TABLE a.t OF a.y ( v WITH OPTIONS NOT NULL )',
    );
    expect(changed('CREATE TABLE a.t OF a.y', table({}))).toBe('CREATE TABLE a.t OF a.y');
  });

  it('makes every table survive a crash', () => {
    const unlogged = `CREATE UNLOGGED TABLE a.t (v text DEFAULT 'x'::text)`;
    expect(changed(unlogged, {})).toBe(`CREATE TABLE a.t (v text DEFAULT 'x'::text)`);
    expect(changed(unlogged, table({ defaults: new Set(['v']) }))).toBe(
      'CREATE TABLE a.t ( v text )',
    );
  });
});

describe('other statements', () => {
  it('takes the default and the checks out of a domain', () => {
    const sql = `CREATE DOMAIN a.d AS text COLLATE "C" CONSTRAINT nn NOT NULL DEFAULT 'x'::text
      CONSTRAINT c1 CHECK ((VALUE <> 'b'::text))
      CONSTRAINT c2 CHECK ((VALUE <> 'c'::text))`;
    const domains = (change: { default: boolean; checks: Set<string> }) => ({
      domains: new Map([[nameKey('a', 'd'), change]]),
    });
    expect(changed(sql, domains({ default: true, checks: new Set(['c1', 'c2']) }))?.trim()).toBe(
      'CREATE DOMAIN a.d AS text COLLATE "C" CONSTRAINT nn NOT NULL',
    );
    expect(changed(sql, domains({ default: false, checks: new Set(['c1']) }))).toBe(
      `CREATE DOMAIN a.d AS text COLLATE "C" CONSTRAINT nn NOT NULL DEFAULT 'x'::text ` +
        `CONSTRAINT c2 CHECK ((VALUE <> 'c'::text))`,
    );
  });

  it('gives labels a neutral name', () => {
    const sql = `CREATE TYPE a.e AS ENUM (\n 'calm',\n 'it''s x'\n)`;
    const labels = (entries: [string, string][]) => ({
      labels: new Map([[nameKey('a', 'e'), new Map(entries)]]),
    });
    expect(changed(sql, labels([["it's x", 'left_out_1']]))).toBe(
      `CREATE TYPE a.e AS ENUM ('calm', 'left_out_1')`,
    );
    expect(() => changed(sql, labels([['unknown', 'left_out_1']]))).toThrow(UnreadableSqlError);
  });

  it('forgets where a sequence began', () => {
    expect(changed('CREATE SEQUENCE a.s START WITH 918 INCREMENT BY 1', {})).toBe(
      'CREATE SEQUENCE a.s INCREMENT BY 1',
    );
    expect(changed('CREATE SEQUENCE a.s START WITH -1 INCREMENT BY -1', {})).toBe(
      'CREATE SEQUENCE a.s INCREMENT BY -1',
    );
    expect(
      changed(
        'ALTER TABLE a.t ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME a.s START WITH 9 CACHE 1)',
        {},
      ),
    ).toBe(
      'ALTER TABLE a.t ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME a.s CACHE 1)',
    );
  });

  it('drops what speaks of a column or a partition that is gone', () => {
    const columns = table({ columns: new Set(['x']) });
    expect(changed('ALTER TABLE ONLY a.t ALTER COLUMN x SET STATISTICS 5', columns)).toBeNull();
    expect(changed('ALTER TABLE ONLY a.t ALTER COLUMN y SET STATISTICS 5', columns)).not.toBeNull();
    const attach = "ALTER TABLE ONLY a.t ATTACH PARTITION a.part FOR VALUES IN ('x')";
    expect(changed(attach, {}, ['part'])).toBeNull();
    expect(changed(attach, {})).not.toBeNull();
    const owned = (column: string) => `ALTER SEQUENCE a.s OWNED BY a.t.${column}`;
    expect(changed(owned('x'), columns)).toBeNull();
    expect(changed(owned('y'), columns)).toBe(owned('y'));
    expect(changed(owned('y'), {}, ['t'])).toBeNull();
    const index = 'ALTER INDEX a.i ATTACH PARTITION a.part_i';
    expect(changed(index, {}, ['part_i'])).toBeNull();
    expect(changed(index, {}, ['i'])).toBeNull();
    expect(changed(index, {})).not.toBeNull();
  });
});
