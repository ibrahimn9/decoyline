import { CANARIES, searchText, startSampleSource, testedMajors } from '@decoyline/testing';
import type { SampleSource } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readStructure, withSource } from '../src/structure/index.ts';
import type { Structure, Table } from '../src/structure/index.ts';
import { addressOf } from './support.ts';

describe.each(testedMajors())('readStructure on PostgreSQL %i (LLD 2 §2)', (major) => {
  let source: SampleSource;
  let structure: Structure;

  beforeAll(async () => {
    source = await startSampleSource(major);
    structure = await withSource(addressOf(source.readerUrl), readStructure);
  });
  afterAll(async () => {
    await source.stop();
  });

  const table = (schema: string, name: string): Table => {
    const found = structure.tables.find((t) => t.schema === schema && t.name === name);
    if (!found) throw new Error(`no table ${schema}.${name}`);
    return found;
  };
  const column = (schema: string, tableName: string, name: string) =>
    table(schema, tableName).columns.find((c) => c.name === name);

  it('lists tables with their keys, and partitions only through their table', () => {
    const names = structure.tables.map(({ schema, name }) => `${schema}.${name}`);
    expect(names).toContain('sales.orders');
    expect(names.filter((name) => name.startsWith('sales.orders_'))).toEqual([]);
    expect(names).toContain('objects.Odd "name"; DROP TABLE x; --');
    expect(names).not.toContain('objects.partner_rows');
    expect(table('sales', 'orders')).toMatchObject({
      partitioned: true,
      keyColumns: ['id', 'placed_on'],
      problem: null,
    });
    expect(table('sales', 'order_lines').keyColumns).toEqual(['order_id', 'placed_on', 'line_no']);
    expect(table('crm', 'sign_ins').keyColumns).toEqual([]);
    expect(table('crm', 'customers').rowEstimate).toBe(301);
  });

  it('knows the plain type and the length behind arrays, ranges and domains', () => {
    const type = (name: string) => {
      const found = column('types', 'scalars', name)?.type;
      return [found?.base, found?.modifier];
    };
    expect(type('c_varchar')).toEqual(['varchar', 44]);
    expect(type('c_numeric')).toEqual(['numeric', ((20 << 16) | 6) + 4]);
    expect(type('c_domain')).toEqual(['text', -1]);
    expect(type('c_tsrange')).toEqual(['timestamp', -1]);
    expect(type('c_int8multirange')).toEqual(['int8', -1]);
    expect(column('types', 'arrays', 'a_bigint')?.type).toMatchObject({
      base: 'int8',
      array: true,
    });
    expect(structure.firstLabels.get('types.mood')).toBe('calm');
  });

  it('lists what must not repeat, what chooses a partition, and checks', () => {
    expect(table('crm', 'customers').uniqueSets).toEqual([['id'], ['email']]);
    expect(table('crm', 'addresses').uniqueSets).toEqual([['id'], ['id', 'customer_id']]);
    expect(table('sales', 'orders').partitionColumns).toEqual(['placed_on']);
    expect(table('crm', 'customers').partitionColumns).toEqual([]);
    expect(table('crm', 'customers').longValues).toBe(false);
    const checks = structure.checks.map(({ table: name, columns }) => `${name}.${columns.join()}`);
    expect(checks).toContain('order_lines.quantity');
    expect(checks).toContain('attachments.subject_type');
    expect(checks).toContain('mandatory.m_checked');
  });

  it('reads what masking needs to know about a column', () => {
    expect(column('crm', 'customers', 'email')).toEqual({
      name: 'email',
      typeName: 'text',
      type: {
        family: 'text',
        base: 'text',
        modifier: -1,
        array: false,
        range: false,
        problem: null,
      },
      operatorSchema: 'pg_catalog',
      collation: ['pg_catalog', 'default'],
      nullable: false,
      unique: true,
      generated: false,
    });
    expect(column('crm', 'customers', 'phone')).toMatchObject({ nullable: true, unique: false });
    expect(column('objects', 'tickets', 'summary')).toMatchObject({ generated: true });
    expect(column('types', 'scalars', 'c_citext')?.operatorSchema).not.toBe('pg_catalog');
    expect(column('types', 'scalars', 'c_varchar')?.typeName).toBe('character varying(40)');
    expect(column('types', 'scalars', 'c_enum')).toMatchObject({
      typeName: 'types.mood',
      type: { family: 'enum' },
    });
    expect(column('types', 'arrays', 'a_domain')?.type).toEqual({
      family: 'text',
      base: 'text',
      modifier: -1,
      array: true,
      range: false,
      problem: null,
    });
    expect(column('types', 'scalars', 'c_int8multirange')?.type).toMatchObject({
      family: 'integer',
      range: true,
    });
  });

  it('knows every type of the sample source, except composite ones', () => {
    const unknown = structure.tables.flatMap((t) =>
      t.columns.filter((c) => c.type.problem !== null).map((c) => `${t.name}.${c.name}`),
    );
    expect(unknown.sort()).toEqual(['arrays.a_composite', 'scalars.c_composite']);
  });

  it('reads links: loops, composite keys, partitions, and whether an index helps', () => {
    const links = structure.links.map((link) => {
      const end = (t: { schema: string; name: string }, columns: string[]) =>
        `${t.schema}.${t.name}(${columns.join()})`;
      const flags = `${link.nullable ? ' nullable' : ''}${link.indexed ? ' indexed' : ''}`;
      return `${end(link.child, link.childColumns)} -> ${end(link.parent, link.parentColumns)}${flags}`;
    });
    expect(links.filter((text) => /^(crm|sales)/.test(text)).sort()).toEqual([
      'crm.addresses(customer_id) -> crm.customers(id) indexed',
      'crm.customers(default_address_id) -> crm.addresses(id) nullable indexed',
      'crm.customers(referred_by) -> crm.customers(id) nullable indexed',
      'crm.employees(manager_id) -> crm.employees(id) nullable',
      'crm.employees(team_id) -> crm.teams(id)',
      'crm.sign_ins(customer_id) -> crm.customers(id) nullable',
      'crm.teams(lead_id) -> crm.employees(id)',
      'sales.order_lines(order_id,placed_on) -> sales.orders(id,placed_on) indexed',
      'sales.order_lines(sku) -> sales.products(sku)',
      'sales.orders(customer_id) -> crm.customers(id) indexed',
      'sales.orders(handled_by) -> crm.employees(id) nullable',
    ]);
    if (major >= 18) {
      expect(links).toContain('since_18.discounts(sku) -> since_18.prices(sku)');
    }
  });

  it('lists what no copy will have, with a reason (FR-SRC-04)', () => {
    const listed = structure.notCopied.map(({ kind, name }) => `${kind}: ${name}`);
    expect(listed).toEqual(
      expect.arrayContaining([
        'event trigger: notice_ddl',
        'extension: dblink',
        'foreign data wrapper: partner_wrapper',
        'foreign server: partner',
        'foreign table: objects.partner_rows',
        'large objects: 1',
        'publication: tickets_out',
        'settings of the database: 1',
        'subscription: tickets_in',
        'text search configuration: objects.simple_search',
        'user mappings: 1',
      ]),
    );
    expect(listed.filter((text) => text.startsWith('comments: '))).toHaveLength(1);
    expect(structure.notCopied.every(({ reason }) => reason !== '')).toBe(true);
  });

  it('reads every definition that holds a canary (BR-14, ADR-017)', () => {
    const texts = structure.definitions.map(({ text }) => text).join('\n');
    const found = new Set(searchText(texts, 'definitions').map(({ canary }) => canary));
    // 01xx: types. 02xx to 0239: definitions. 03xx: newer versions. The rest are never copied.
    const expected = CANARIES.filter(
      ({ id, place, since }) =>
        /definitions$|^pg_(proc|type|enum|aggregate)$/.test(place) &&
        place !== 'publication definitions' &&
        id !== 'CANARY-event-trigger-0232' &&
        (since ?? 0) <= major,
    ).map(({ id }) => id);
    expect(expected.length).toBeGreaterThan(20);
    expect(expected.filter((id) => !found.has(id))).toEqual([]);
  });

  it('shows no value outside the text of a definition (BR-31)', () => {
    const shown = {
      ...structure,
      checks: structure.checks.map(({ name }) => name),
      definitions: structure.definitions.map(({ kind, identity }) => [kind, identity]),
    };
    expect(searchText(JSON.stringify(shown), 'structure')).toEqual([]);
  });
});
