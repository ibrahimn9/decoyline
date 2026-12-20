import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  InvalidSqlNameError,
  joinSql,
  literal,
  qualified,
  quoteIdent,
  sql,
  typeName,
  wholeNumber,
} from '../src/sql/index.ts';

describe('quoteIdent (NFR-SEC-03)', () => {
  it('quotes ordinary, odd and hostile names', () => {
    expect(quoteIdent('customers')).toBe('"customers"');
    expect(quoteIdent('Order Lines')).toBe('"Order Lines"');
    expect(quoteIdent('x"; DROP TABLE y; --')).toBe('"x""; DROP TABLE y; --"');
  });

  it('refuses names PostgreSQL would refuse or cut', () => {
    expect(() => quoteIdent('')).toThrow(InvalidSqlNameError);
    expect(() => quoteIdent('a\0b')).toThrow(InvalidSqlNameError);
    expect(() => quoteIdent('a'.repeat(63))).not.toThrow();
    expect(() => quoteIdent('a'.repeat(64))).toThrow(InvalidSqlNameError);
    expect(() => quoteIdent('é'.repeat(32))).toThrow(InvalidSqlNameError);
  });

  it('never lets a name end its own quotes', async () => {
    const name = fc
      .string({ unit: 'binary', minLength: 1, maxLength: 15 })
      .filter((s) => !s.includes('\0'));
    await fc.assert(
      fc.property(name, (s) => {
        const inside = quoteIdent(s).slice(1, -1);
        expect(inside.replaceAll('""', '')).not.toContain('"');
        expect(inside.replaceAll('""', '"')).toBe(s);
      }),
    );
  });
});

describe('sql', () => {
  it('joins trusted parts', () => {
    const columns = joinSql([quoteIdent('a'), quoteIdent('b')], sql`, `);
    expect(sql`SELECT ${columns} FROM ${qualified('public', 't"t')} WHERE id = $1`).toBe(
      'SELECT "a", "b" FROM "public"."t""t" WHERE id = $1',
    );
    // @ts-expect-error a plain string is not trusted SQL
    expect(sql`SELECT ${'x'}`).toBe('SELECT x');
  });

  it('escapes text for statements without parameters', () => {
    expect(literal("it's")).toBe("'it''s'");
    expect(literal("\\' OR 1=1")).toBe(" E'\\\\'' OR 1=1'");
    expect(() => literal('a\0')).toThrow(InvalidSqlNameError);
  });

  it('writes whole numbers, and nothing else', () => {
    expect(wholeNumber(10_000)).toBe('10000');
    for (const value of [-1, 1.5, NaN, Infinity])
      expect(() => wholeNumber(value)).toThrow(RangeError);
  });

  it('accepts a type as PostgreSQL writes it, and nothing that could be more', () => {
    for (const name of [
      'integer',
      'numeric(10,-2)',
      'timestamp(3) without time zone',
      '"My ""odd"" -- type"[]',
      'tools.citext',
      '"données"."état"',
    ]) {
      expect(typeName(name)).toBe(name);
    }
    for (const name of [
      '',
      'int; DROP TABLE x',
      "text 'a'",
      'int -- x',
      'int /* x */',
      '"open',
      `${'""'.repeat(60)};`,
      'état',
    ]) {
      expect(() => typeName(name)).toThrow(InvalidSqlNameError);
    }
  });
});
