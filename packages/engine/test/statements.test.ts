import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { readStatements, UnreadableSqlError } from '../src/master/statements.ts';

const texts = (sql: string) => readStatements(sql).map(({ text }) => text);

describe('reading SQL written by pg_restore', () => {
  it('splits at the end of statements only', () => {
    expect(texts('SET a = 1;\n-- b; c\n\nCREATE TABLE "x;y" (a text DEFAULT \';\');\n')).toEqual([
      'SET a = 1',
      'CREATE TABLE "x;y" (a text DEFAULT \';\')',
    ]);
  });

  it('keeps a function body whole, whatever is in it', () => {
    const body = "CREATE FUNCTION f() RETURNS text\n    AS $_$ SELECT ';'; -- $$ ; '\n $_$";
    expect(texts(`${body};SELECT 1;`)).toEqual([body, 'SELECT 1']);
    const atomic = `CREATE FUNCTION f() RETURNS integer LANGUAGE sql
      BEGIN ATOMIC SELECT CASE WHEN true THEN 1 ELSE 2 END; SELECT 2; END`;
    expect(texts(`${atomic};\nSELECT 1;`)).toEqual([atomic, 'SELECT 1']);
  });

  it('keeps a rule with several actions whole', () => {
    const rule = 'CREATE RULE r AS ON DELETE TO t DO (SELECT 1; SELECT 2; )';
    expect(texts(`${rule};`)).toEqual([rule]);
  });

  it('reads comments inside comments', () => {
    expect(texts('/* a /* b; */ c; */ SELECT 1;')).toEqual(['SELECT 1']);
  });

  it('skips the guard around the script and refuses any other command', () => {
    expect(texts('\\restrict abcDEF12\nSELECT 1;\n\\unrestrict abcDEF12\n')).toEqual(['SELECT 1']);
    expect(() => readStatements('\\connect other\nSELECT 1;')).toThrow(UnreadableSqlError);
  });

  it('gives names and texts without their quotes', () => {
    const [statement] = readStatements(`CREATE "a""b" 'it''s' E'a\\'b\\\\';`);
    expect(statement?.tokens.map(({ kind, value }) => [kind, value])).toEqual([
      ['word', 'create'],
      ['name', 'a"b'],
      ['text', "it's"],
      ['text', "a'b\\"],
    ]);
  });

  it.each(["SELECT 'a;", 'SELECT "a;', 'SELECT $a$ ;', 'SELECT 1', 'SELECT );', '/* a'])(
    'refuses a script that ends in the middle: %s',
    (sql) => {
      expect(() => readStatements(sql)).toThrow(UnreadableSqlError);
    },
  );

  it('never repeats the script in an error', () => {
    const attempt = () => readStatements("SELECT 'jane@example.com");
    expect(attempt).toThrow(UnreadableSqlError);
    expect(attempt).not.toThrow(/jane/);
  });

  it('finds the same statements again, whatever is quoted in them', async () => {
    const quoted = fc.oneof(
      fc.string().map((s) => `'${s.replaceAll("'", "''")}'`),
      fc.string({ minLength: 1 }).map((s) => `"${s.replaceAll('"', '""')}"`),
      fc.string().map((s) => `$tag$${s.replaceAll('$', '')}$tag$`),
      fc.constantFrom('SELECT', '(a;b)', 'x', '1.5', '::text', '-- c;\n', '/* ; */'),
    );
    const statement = fc
      .array(quoted, { minLength: 1 })
      .map((parts) => `SELECT ${parts.join(' ')} END`);
    await fc.assert(
      fc.property(fc.array(statement), (all) => {
        expect(texts(all.map((one) => `${one};\n`).join(''))).toEqual(all);
      }),
    );
  });
});
