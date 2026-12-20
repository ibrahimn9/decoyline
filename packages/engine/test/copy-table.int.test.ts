import { startPostgres, testedMajors, urlFor, withClient } from '@decoyline/testing';
import type { TestPostgres } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { addKeys, copyMasked, targetFor } from './mask-support.ts';
import type { MaskedCopy } from './mask-support.ts';
import { keepAll } from './slice-support.ts';
import { addressOf } from './support.ts';
import type { ColumnRule } from '../src/mask/index.ts';
import { columnId } from '../src/plan/index.ts';
import { withSource } from '../src/structure/index.ts';

const ODD = 'tab\there, back\\slash \\N, new\nline, return\r, "quote", 🦆 é, \\.';

describe.each(testedMajors())('copying one table on PostgreSQL %i (LLD 4 §6)', (major) => {
  let server: TestPostgres;
  let target: string;
  let copies = 0;

  beforeAll(async () => {
    server = await startPostgres({ major });
    await withClient(server.adminUrl, async (admin) => {
      await admin.query(`
        CREATE ROLE reader LOGIN PASSWORD 'x';
        GRANT pg_read_all_data TO reader;
        CREATE EXTENSION citext;
        CREATE TABLE odd (
          id integer PRIMARY KEY, body text, list text[], price money, span interval,
          data bytea, doc xml, code char(6), at timestamptz, big double precision
        );
        CREATE TABLE nothing ();
        INSERT INTO nothing SELECT FROM generate_series(1, 5);

        CREATE TABLE parents (
          id bigint PRIMARY KEY, code citext UNIQUE, fixed char(12) UNIQUE, short varchar(40) UNIQUE
        );
        CREATE TABLE kids (
          id integer PRIMARY KEY,
          parent_id integer REFERENCES parents,
          code citext REFERENCES parents (code),
          fixed char(12) REFERENCES parents (fixed),
          short varchar(14) REFERENCES parents (short)
        );
        INSERT INTO parents SELECT i, 'Code' || i, 'F' || i, 'S' || i FROM generate_series(1, 5000) i;
        INSERT INTO kids SELECT i, i, upper('Code' || i), 'F' || i, 'S' || i
          FROM generate_series(1, 5000) i;

        CREATE TABLE broken (id integer PRIMARY KEY, number integer);
        INSERT INTO broken SELECT i, i FROM generate_series(1, 9000) i;
        INSERT INTO broken VALUES (9001, -736451982);

        CREATE TABLE wide (id integer PRIMARY KEY, body text);
        INSERT INTO wide SELECT i, repeat(md5(i::text), 1000) FROM generate_series(1, 12000) i;
      `);
      await admin.query(
        `INSERT INTO odd VALUES (1, $1, ARRAY[$1, NULL, ''], -1234.5, '-1 day 02:03:04.5', '\\xdeadbeef',
                                 '<a b="c">d</a>', 'ab', '2024-02-29 12:34:56.789+02', 0.1),
                                (2, '', '{}', NULL, NULL, '', NULL, '', NULL, NULL)`,
        [ODD],
      );
    });
    target = await targetFor(server.adminUrl);
  });
  afterAll(async () => {
    await server.stop();
  });

  /** Everything Kept, except for the masks given as `table.column`. */
  function copyOf(root: string, masks: Record<string, string> = {}): Promise<[string, MaskedCopy]> {
    copies += 1;
    const schema = `copy_${copies}`;
    const address = addressOf(urlFor(server.adminUrl, { user: 'reader', password: 'x' }));
    return withSource(address, (session) =>
      withClient(target, async (admin) => {
        // The copies server may be set up in another way than the source.
        await admin.query(`SET datestyle = 'SQL, DMY'; SET intervalstyle = 'iso_8601'`);
        const copy = await copyMasked(session, admin, {
          rules: {
            root: { schema: 'public', name: root },
            share: 100,
            alwaysInclude: [],
            links: [],
          },
          schema,
          decide: ({ tables, links }) => {
            const all = tables.filter(({ name }) => root === 'wide' || name !== 'wide');
            const rules = keepAll({ tables: all });
            for (const [label, maskKind] of Object.entries(masks)) {
              const [table = '', column = ''] = label.split('.');
              const id = columnId('public', table, column);
              const rule = rules.get(id);
              if (!rule) throw new Error(`no column ${label}`);
              const masked: ColumnRule = { ...rule, state: 'masked', maskKind };
              rules.set(id, masked);
            }
            expect(links.length).toBeGreaterThan(0);
            return rules;
          },
        });
        if (root === 'parents') expect(await addKeys(admin, copy)).toBe(4);
        return [schema, copy];
      }),
    );
  }
  const rows = async (text: string, values: unknown[] = []) =>
    (await withClient(target, (admin) => admin.query<Record<string, unknown>>(text, values))).rows;
  const place = ([schema, { prepared }]: [string, MaskedCopy], name: string) =>
    `${schema}.t${prepared.tables.findIndex((table) => table.name === name)}`;

  it('writes every kept value exactly as it was', async () => {
    const copy = await copyOf('odd');
    const [difference] = await rows(
      `SELECT count(*)::integer AS n FROM (
         (SELECT o::text FROM odd o EXCEPT ALL SELECT c::text FROM ${place(copy, 'odd')} c) UNION ALL
         (SELECT c::text FROM ${place(copy, 'odd')} c EXCEPT ALL SELECT o::text FROM odd o)) d`,
    );
    expect(difference?.n).toBe(0);
    const [odd] = await rows(`SELECT body = $1 AS same FROM ${place(copy, 'odd')} WHERE id = 1`, [
      ODD,
    ]);
    expect(odd?.same).toBe(true);
    const [empty] = await rows(`SELECT count(*)::integer AS n FROM ${place(copy, 'nothing')}`);
    expect(empty?.n).toBe(5);
  });

  it('keeps links of mixed types and lengths joined (FR-MSK-04)', async () => {
    const kinds = ['parents.id', 'kids.parent_id', 'parents.code', 'kids.code'];
    const copy = await copyOf(
      'parents',
      Object.fromEntries(
        [...kinds, 'parents.fixed', 'kids.fixed', 'parents.short', 'kids.short'].map((label) => [
          label,
          'identifier',
        ]),
      ),
    );
    const [row] = await rows(
      `SELECT count(*)::integer AS n, max(length(p.short)) AS short, min(p.id) >= 2 ^ 30 AS ids
       FROM ${place(copy, 'parents')} p JOIN ${place(copy, 'kids')} k
         ON k.parent_id = p.id AND k.code = p.code AND k.fixed = p.fixed AND k.short = p.short`,
    );
    expect(row).toEqual({ n: 5000, short: 14, ids: true });
  });

  it('writes nothing of a table if one value can’t be masked', async () => {
    const error = await copyOf('broken', { 'broken.number': 'identifier' }).catch(
      (reason: unknown) => reason,
    );
    expect(error).toMatchObject({
      name: 'MaskError',
      message: 'public.broken.number: a key is outside the range that can be remapped',
    });
    const left = await rows(
      `SELECT c.oid::regclass::text AS name FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
       WHERE a.attname = 'number' AND c.relnamespace = 'copy_${copies}'::regnamespace`,
    );
    expect(left).toHaveLength(1);
    const [count] = await rows(`SELECT count(*)::integer AS n FROM ${String(left[0]?.name)}`);
    expect(count?.n).toBe(0);
  });

  it('holds only a few batches in memory (NFR-PERF-03)', async () => {
    // 384 MB of text.
    let most = 0;
    const before = process.memoryUsage().rss;
    const timer = setInterval(() => {
      most = Math.max(most, process.memoryUsage().rss - before);
    }, 20);
    try {
      const copy = await copyOf('wide');
      const [row] = await rows(`SELECT count(*)::integer AS n FROM ${place(copy, 'wide')}`);
      expect(row?.n).toBe(12_000);
    } finally {
      clearInterval(timer);
    }
    expect(most / 2 ** 20).toBeLessThan(400);
  }, 120_000);
});
