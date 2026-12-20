import {
  searchText,
  startPostgres,
  startSampleSource,
  testedMajors,
  urlFor,
  withClient,
} from '@decoyline/testing';
import type { SampleSource, TestPostgres } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildCopy, keepAll, keysOf } from './slice-support.ts';
import { addressOf } from './support.ts';
import { chooseSlice, DEFAULT_LIMITS, makePlan, prepareSlice } from '../src/plan/index.ts';
import type { LinkRule, Plan, SliceRules } from '../src/plan/index.ts';
import { readStructure, withSource } from '../src/structure/index.ts';
import type { SourceAddress, Structure, TableName } from '../src/structure/index.ts';

const MASK_KEY = Buffer.alloc(32, 7);
const FRANCE = { language: 'fr', country: 'FR' } as const;

interface Change extends Partial<Omit<SliceRules, 'columns'>> {
  undecided?: string[];
}

/** Plans a slice of a source in which every column is Kept, except the undecided ones. */
async function plan(
  address: SourceAddress,
  root: TableName,
  { undecided = [], ...change }: Change = {},
  limits = {},
): Promise<Plan> {
  return withSource(address, async (session) => {
    const columns = keepAll(await readStructure(session), undecided);
    const rules = {
      root,
      share: 100,
      alwaysInclude: [],
      links: [],
      objects: new Map(),
      ...change,
      columns,
    };
    return makePlan(session, rules, { maskKey: MASK_KEY, settings: FRANCE, limits });
  });
}

const rowsIn = ({ tables }: Plan) =>
  Object.fromEntries(tables.map(({ name, rows }) => [name, rows]));
const tableIn = ({ tables }: Plan, name: string) => tables.find((table) => table.name === name);
const linkIn = ({ links }: Plan, child: string, column: string) =>
  links.find((link) => link.child.name === child && link.childColumns.includes(column));
const codes = (notes: Plan['warnings']) => notes.map(({ code }) => code);

const added = (
  [child, childColumns]: [TableName, string[]],
  [parent, parentColumns]: [TableName, string[]],
  equals?: string,
): LinkRule => ({
  child,
  parent,
  childColumns,
  parentColumns,
  onlyWhen: equals === undefined ? null : { column: 'subject_type', equals },
  declared: false,
  mode: null,
});

describe.each(testedMajors())('a plan of the sample shop on PostgreSQL %i', (major) => {
  let source: SampleSource;
  let address: SourceAddress;
  const customers = { schema: 'crm', name: 'customers' };

  beforeAll(async () => {
    source = await startSampleSource(major);
    address = addressOf(source.readerUrl);
  });
  afterAll(async () => {
    await source.stop();
  });

  it('counts rows and says why each table is there (FR-SLC-07)', async () => {
    const result = await plan(address, customers, { share: 10 });
    const chosen = tableIn(result, 'customers')?.rows ?? 0;
    expect(chosen).toBeGreaterThan(10);
    expect(chosen).toBeLessThan(60);
    expect(tableIn(result, 'customers')).toMatchObject({ reason: 'root', estimate: 301 });
    expect(tableIn(result, 'orders')).toMatchObject({
      reason: 'follows',
      through: ['sales.orders.customer_id'],
    });
    expect(tableIn(result, 'order_lines')).toMatchObject({
      reason: 'follows',
      through: ['sales.order_lines (order_id, placed_on)'],
    });
    // Two for each order, except for the canary's, which has none.
    const orders = tableIn(result, 'orders')?.rows ?? 0;
    expect([2 * orders, 2 * orders - 2]).toContain(tableIn(result, 'order_lines')?.rows);
    expect(tableIn(result, 'products')).toMatchObject({
      reason: 'needed',
      through: ['sales.order_lines.sku'],
    });
    expect(tableIn(result, 'countries')).toMatchObject({ rows: 3, reason: 'whole' });
    expect(linkIn(result, 'customers', 'default_address_id')).toMatchObject({
      mode: 'soft',
      emptied: 0,
    });
    const referred = linkIn(result, 'customers', 'referred_by');
    expect(referred?.mode).toBe('soft');
    expect(referred?.emptied).toBeGreaterThan(0);
    expect(referred?.emptied).toBeLessThanOrEqual(referred?.filled ?? 0);
    expect(result.problems).toEqual([]);
    expect(result.rows).toBe(result.tables.reduce((sum, { rows }) => sum + rows, 0));
    expect(result.dataAsOf).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(result.warnings.map(({ message }) => message)).toContainEqual(
      expect.stringMatching(/^crm\.(employees|teams), crm\.(employees|teams) need each other/),
    );
  });

  it('is the same every time, and grows with the share (FR-SLC-09, BR-25)', async () => {
    const small = await plan(address, customers, { share: 5 });
    const again = await plan(address, customers, { share: 5 });
    expect({ ...again, dataAsOf: '' }).toEqual({ ...small, dataAsOf: '' });
    const large = await plan(address, customers, { share: 50 });
    expect(large.rows).toBeGreaterThan(small.rows);
  });

  it('always includes the rows a person asked for, and counts those that are not there', async () => {
    const result = await plan(address, customers, {
      share: 0.1,
      alwaysInclude: [['873645129'], ['1'], ['999999999'], ['not a number'], ['1', '2']],
    });
    expect(tableIn(result, 'customers')?.rows).toBeGreaterThanOrEqual(2);
    expect(result.warnings).toContainEqual({
      code: 'always_include_missing',
      message: "3 of the rows to always include aren't in crm.customers.",
    });
    // A plan is stored and shown. The customer's key, like everything else of them, isn't in it.
    const text = JSON.stringify(result);
    expect(text).not.toContain('not a number');
    expect(searchText(text, 'plan')).toEqual([]);
  });

  it('follows links that depend on another column (FR-SLC-05)', async () => {
    const attachments = { schema: 'crm', name: 'attachments' };
    const orders = { schema: 'sales', name: 'orders' };
    const toCustomer = added([attachments, ['subject_id']], [customers, ['id']], 'Customer');
    const toOrder = added([attachments, ['subject_id']], [orders, ['id']], 'Order');

    const without = await plan(address, customers, { share: 10 });
    expect(tableIn(without, 'attachments')).toMatchObject({ rows: 61, reason: 'whole' });

    const all = await plan(address, customers, { links: [toCustomer, toOrder] });
    expect(tableIn(all, 'attachments')).toMatchObject({ rows: 61, reason: 'follows' });
    const one = await plan(address, customers, { links: [toCustomer] });
    expect(tableIn(one, 'attachments')?.rows).toBe(31);
  });

  it('says which link can’t work, and goes on', async () => {
    const result = await plan(address, customers, {
      share: 20,
      undecided: ['orders.customer_id', 'orders.handled_by'],
    });
    expect(result.problems).toEqual([
      {
        code: 'link_blocked',
        message:
          'sales.orders.customer_id must point at a row of crm.customers, but sales.orders.customer_id is left out.',
      },
    ]);
    expect(result.warnings).toContainEqual({
      code: 'link_not_copied',
      message: 'sales.orders.handled_by will point nowhere: sales.orders.handled_by is left out.',
    });
    expect(linkIn(result, 'orders', 'handled_by')).toMatchObject({ mode: 'cut', chosen: false });
  });

  it('refuses to cut a link that can’t be empty (BR-23)', async () => {
    const link = (mode: 'cut' | 'soft', child: TableName, column: string, to: TableName) => ({
      ...added([child, [column]], [to, ['id']]),
      declared: true,
      mode,
    });
    const orders = { schema: 'sales', name: 'orders' };
    const employees = { schema: 'crm', name: 'employees' };
    const result = await plan(address, customers, {
      share: 20,
      links: [
        link('cut', orders, 'customer_id', customers),
        link('cut', orders, 'handled_by', employees),
      ],
    });
    expect(codes(result.problems)).toEqual(['link_cannot_be_cut']);
    expect(linkIn(result, 'orders', 'customer_id')).toMatchObject({ mode: 'follow' });
    const handled = linkIn(result, 'orders', 'handled_by');
    expect(handled).toMatchObject({ mode: 'cut', chosen: true });
    expect(handled?.emptied).toBe(handled?.filled);
    expect(handled?.emptied).toBeGreaterThan(0);
  });

  it('stops at the limit and names the link that grew most (FR-SLC-08)', async () => {
    const result = await plan(address, customers, {}, { rows: 1500 });
    expect(result.problems).toEqual([
      {
        code: 'too_many_rows',
        message: expect.stringMatching(
          /^The slice has more than 1,500 rows, your limit\. Most came through (crm|sales)\.\w+/,
        ) as string,
      },
    ]);
    expect(result.tables).toEqual([]);
    expect(result.mostRowsThrough).not.toBeNull();
  });

  it('needs a root table with a primary key', async () => {
    const signIns = await plan(address, { schema: 'crm', name: 'sign_ins' });
    expect(codes(signIns.problems)).toEqual(['root_unusable']);
    const gone = await plan(address, { schema: 'crm', name: 'nothing' });
    expect(gone.problems[0]?.message).toContain('has no such table');
  });

  it('can be built into a copy without a broken link (NFR-COR-01)', async () => {
    const { prepared, slice } = await withSource(address, async (session) => {
      const structure = await readStructure(session);
      const rules: SliceRules = {
        root: customers,
        share: 15,
        alwaysInclude: [['873645129']],
        objects: new Map(),
        links: [],
        columns: keepAll(structure),
      };
      // Only the shop: the other schemas hold types that can't be loaded with SELECT alone.
      const shop = (table: TableName) => ['crm', 'sales'].includes(table.schema);
      const ready = prepareSlice(
        {
          tables: structure.tables.filter(shop),
          links: structure.links.filter(({ child, parent }) => shop(child) && shop(parent)),
        },
        rules,
      );
      if ('code' in ready) throw new Error(ready.message);
      const chosen = await chooseSlice(session, ready, rules, MASK_KEY, DEFAULT_LIMITS);
      return { prepared: ready, slice: chosen.slice };
    });
    const emptied = await withClient(source.adminUrl, (admin) =>
      buildCopy(admin, prepared, slice, 'shop_copy'),
    );
    expect(slice.links.map((link) => link.emptied)).toEqual(emptied);
    const signIns = prepared.tables.findIndex(({ name }) => name === 'sign_ins');
    expect(keysOf(slice, signIns).length).toBeGreaterThan(1);
  });
});

describe.each(testedMajors())('slices of difficult structures on PostgreSQL %i', (major) => {
  let server: TestPostgres;
  let address: SourceAddress;
  let structure: Structure;

  beforeAll(async () => {
    server = await startPostgres({ major });
    await withClient(server.adminUrl, async (admin) => {
      await admin.query(`
        CREATE ROLE reader LOGIN PASSWORD 'x';
        GRANT pg_read_all_data TO reader;

        -- The overlapping loops of prototype 4.
        CREATE SCHEMA loops;
        SET search_path = loops;
        CREATE TABLE shared (id int PRIMARY KEY);
        CREATE TABLE a (id int PRIMARY KEY, b_id int);
        CREATE TABLE b (id int PRIMARY KEY, c_id int, shared_id int REFERENCES shared);
        CREATE TABLE c (id int PRIMARY KEY, a_id int, e_id int);
        CREATE TABLE e (id int PRIMARY KEY, b_id int, boss int REFERENCES e);
        CREATE TABLE root (id int PRIMARY KEY, fav int);
        CREATE TABLE kid (id int PRIMARY KEY, root_id int NOT NULL REFERENCES root,
                          a_id int REFERENCES a);
        INSERT INTO shared SELECT generate_series(1, 20);
        INSERT INTO a SELECT i, 1 + (i * 7) % 5000 FROM generate_series(1, 5000) i;
        INSERT INTO b SELECT i, 1 + (i * 11) % 5000, 1 + i % 20 FROM generate_series(1, 5000) i;
        INSERT INTO c SELECT i, 1 + (i * 13) % 5000, 1 + (i * 17) % 5000
          FROM generate_series(1, 5000) i;
        INSERT INTO e SELECT i, 1 + (i * 19) % 5000, nullif(i / 2, 0)
          FROM generate_series(1, 5000) i;
        INSERT INTO root SELECT i, i FROM generate_series(1, 10000) i;
        INSERT INTO kid SELECT i, 1 + i % 10000, CASE WHEN i % 400 = 0 THEN 1 + i % 5000 END
          FROM generate_series(1, 40000) i;
        ALTER TABLE a ADD FOREIGN KEY (b_id) REFERENCES b;
        ALTER TABLE b ADD FOREIGN KEY (c_id) REFERENCES c;
        ALTER TABLE c ADD FOREIGN KEY (a_id) REFERENCES a, ADD FOREIGN KEY (e_id) REFERENCES e;
        ALTER TABLE e ADD FOREIGN KEY (b_id) REFERENCES b;
        ALTER TABLE root ADD FOREIGN KEY (fav) REFERENCES kid;

        -- Values that are equal and look different.
        CREATE SCHEMA odd;
        CREATE SCHEMA tools;
        CREATE EXTENSION citext SCHEMA tools;
        SET search_path = odd, tools;
        CREATE COLLATION any_case (provider = icu, locale = 'und-u-ks-level2',
                                   deterministic = false);
        CREATE TABLE people (email citext PRIMARY KEY, code text COLLATE "C" UNIQUE,
                             nick text COLLATE any_case UNIQUE);
        CREATE TABLE letters (id uuid PRIMARY KEY, writer citext NOT NULL REFERENCES people);
        CREATE TABLE codes (id int PRIMARY KEY, code text COLLATE "en-x-icu");
        CREATE TABLE nicks (id int PRIMARY KEY, nick text COLLATE any_case REFERENCES people (nick));
        INSERT INTO people VALUES ('Anna@Example.com', 'A1', 'Annie'), ('bo@example.com', 'B1', 'Bo');
        INSERT INTO letters VALUES
          ('00000000-0000-4000-8000-000000000001', 'anna@example.com'),
          ('00000000-0000-4000-8000-000000000002', 'ANNA@EXAMPLE.COM'),
          ('00000000-0000-4000-8000-000000000003', 'Bo@example.com');
        INSERT INTO codes VALUES (1, 'A1'), (2, 'a1'), (3, 'B1'), (4, 'gone');
        INSERT INTO nicks VALUES (1, 'ANNIE'), (2, 'annie'), (3, 'bo');

        -- Rows without a primary key that point at each other's parents, some of them twins.
        CREATE SCHEMA keyless;
        SET search_path = keyless;
        CREATE TABLE users (id int PRIMARY KEY);
        CREATE TABLE places (id int PRIMARY KEY);
        CREATE TABLE visits (user_id int REFERENCES users, place_id int REFERENCES places);
        CREATE TABLE logs (user_id int REFERENCES users, place_id int REFERENCES places, day date)
          PARTITION BY RANGE (day);
        CREATE TABLE logs_old PARTITION OF logs FOR VALUES FROM (MINVALUE) TO ('2025-01-01');
        CREATE TABLE logs_new PARTITION OF logs FOR VALUES FROM ('2025-01-01') TO (MAXVALUE);
        INSERT INTO users VALUES (1), (2);
        INSERT INTO places SELECT generate_series(1, 9);
        INSERT INTO visits VALUES (1, 3), (1, 3), (2, 4), (NULL, 5);
        INSERT INTO logs VALUES (1, 6, '2024-05-05'), (1, 7, '2025-05-05'), (2, 8, '2025-05-05');
      `);
      if (major >= 18) {
        await admin.query(`
          CREATE SCHEMA periods;
          CREATE EXTENSION btree_gist SCHEMA tools;
          SET search_path = periods, tools;
          CREATE TABLE owners (id int PRIMARY KEY);
          CREATE TABLE rooms (id int, during daterange, owner_id int REFERENCES owners,
                              PRIMARY KEY (id, during WITHOUT OVERLAPS));
          CREATE TABLE stays (id int PRIMARY KEY, room_id int, during daterange,
            FOREIGN KEY (room_id, PERIOD during) REFERENCES rooms (id, PERIOD during));
          INSERT INTO owners VALUES (1), (2), (3);
          INSERT INTO rooms VALUES (1, '[2025-01-01,2025-02-01)', 1),
            (1, '[2025-02-01,2025-03-01)', 2), (2, '[2025-01-01,2025-03-01)', 3);
          INSERT INTO stays VALUES (1, 1, '[2025-01-20,2025-02-10)');
        `);
      }
    });
    address = addressOf(urlFor(server.adminUrl, { user: 'reader', password: 'x' }));
    structure = await withSource(address, readStructure);
  });
  afterAll(async () => {
    await server.stop();
  });

  it('does not let overlapping loops explode (LLD 3 §7, prototype 4)', async () => {
    const result = await plan(address, { schema: 'loops', name: 'root' }, { share: 2 });
    const rows = rowsIn(result);
    expect(rows.root).toBeGreaterThan(140);
    expect(rows.root).toBeLessThan(260);
    expect(rows.kid).toBe(4 * (rows.root ?? 0));
    // Only the few a row needs: following every link brought all 5,000 of each.
    for (const name of ['a', 'b', 'c', 'e']) expect(rows[name]).toBeLessThan(20);
    expect(result.warnings.filter(({ code }) => code === 'loop_of_required_links')).toEqual([]);
  });

  it('asks PostgreSQL which values are equal', async () => {
    const people = { schema: 'odd', name: 'people' };
    const result = await plan(address, people, {
      share: 0.1,
      // Written in another way than in the table.
      alwaysInclude: [['anna@example.com']],
      links: [added([{ schema: 'odd', name: 'codes' }, ['code']], [people, ['code']])],
    });
    expect(rowsIn(result)).toMatchObject({ people: 1, letters: 2, codes: 1, nicks: 2 });

    // From the other side: a letter needs its writer, whatever the case.
    const letter = await plan(
      address,
      { schema: 'odd', name: 'letters' },
      {
        share: 0.1,
        alwaysInclude: [['00000000-0000-4000-8000-000000000002']],
      },
      // Otherwise `nicks`, which has no path from here, is taken whole and needs everyone.
      { wholeTable: 0 },
    );
    expect(rowsIn(letter)).toMatchObject({ letters: 1, people: 1 });
  });

  it('finds rows without a primary key, and what they need (ADR-020)', async () => {
    const result = await plan(
      address,
      { schema: 'keyless', name: 'users' },
      { share: 0.1, alwaysInclude: [['1']] },
      { wholeTable: 0 },
    );
    expect(rowsIn(result)).toMatchObject({ users: 1, visits: 2, logs: 2, places: 3 });
    expect(codes(result.warnings)).toContain('no_primary_key');
  });

  it('refuses an added link between types that can’t be compared', async () => {
    const people = { schema: 'odd', name: 'people' };
    const letters = { schema: 'odd', name: 'letters' };
    const result = await plan(address, people, {
      links: [
        added([letters, ['id']], [people, ['code']]),
        added([letters, ['missing']], [people, ['code']]),
      ],
    });
    expect(
      result.warnings.filter(({ code }) => code === 'added_link_unusable').map((w) => w.message),
    ).toEqual([
      "odd.letters.id isn't used: id (uuid) can't be compared with code (text).",
      "odd.letters.missing isn't used: one of its columns is gone.",
    ]);
  });

  it.runIf(major >= 18)('needs every row a link over a period touches', async () => {
    expect(structure.links.filter(({ period }) => period !== null)).toHaveLength(1);
    const stays = { schema: 'periods', name: 'stays' };
    const result = await plan(address, stays, {}, { wholeTable: 0 });
    expect(rowsIn(result)).toMatchObject({ stays: 1, rooms: 2, owners: 2 });
  });
});
