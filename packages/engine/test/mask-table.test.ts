import { describe, expect, it } from 'vitest';

import { groupColumns, maskTable, readMask } from '../src/mask/index.ts';
import type { About, MaskedColumn, SharedKey, TableToMask } from '../src/mask/index.ts';
import type { ColumnType, Family } from '../src/types.ts';

const KEY = Buffer.alloc(32, 9);
const SETTINGS = { language: 'en', country: 'US' } as const;

const type = (family: Family, base: string, change: Partial<ColumnType> = {}): ColumnType => ({
  family,
  base,
  modifier: -1,
  array: false,
  range: false,
  problem: null,
  ...change,
});
const INTEGER = type('integer', 'int4');
const TEXT = type('text', 'text');

interface Change extends Partial<Omit<MaskedColumn, 'treatment'>> {
  key?: Partial<SharedKey>;
  options?: Record<string, unknown>;
}

function column(name: string, kind: string, change: Change = {}): MaskedColumn {
  const { key, options = {}, ...rest } = change;
  const usual = { name, room: Infinity, bits: 30, ignoreCase: false, ignoreEnd: false } as const;
  return {
    name,
    type: TEXT,
    nullable: true,
    unique: false,
    firstLabel: null,
    treatment:
      kind === 'keep' || kind === 'leave_out'
        ? { do: kind }
        : { do: 'mask', mask: readMask(kind, options), key: { ...usual, ...key } },
    ...rest,
  };
}

const table = (columns: MaskedColumn[], change: Partial<TableToMask> = {}): TableToMask => ({
  label: 'crm.customers',
  columns,
  about: null,
  basedOn: new Map(),
  ...change,
});
const mask = (one: TableToMask, common = new Map<string, ReadonlySet<string>>()) =>
  maskTable(one, KEY, SETTINGS, common);

describe('masking a table', () => {
  it('makes the fakes it made before (FR-MSK-02)', () => {
    // If this fails, every copy of every user changes. Do it only on purpose.
    const kinds: [string, string, Change?][] = [
      ['42', 'identifier', { type: INTEGER }],
      ['42', 'identifier', { type: type('integer', 'int8'), key: { bits: 52 } }],
      ['0b0a7f0e-5a51-4c0e-9d1c-1d2f3a4b5c6d', 'identifier', { type: type('uuid', 'uuid') }],
      ['A-42', 'identifier'],
      ['Nadia Benali', 'name'],
      ['nadia@shop.example', 'email'],
      ['+33 6 12 34 56 78', 'phone'],
      ['5 rue Haute, Lyon', 'address'],
      ['Haute SARL', 'company'],
      ['1987-03-09', 'date_of_birth', { type: type('date', 'date') }],
      ['1234.50', 'amount', { type: type('number', 'numeric') }],
      ['10.1.2.3', 'ip'],
      ['{"a":"text"}', 'json', { options: { paths: { '$.a': { do: 'mask', kind: 'name' } } } }],
    ];
    const { apply } = mask(
      table(kinds.map(([, kind, change], i) => column(`c${i}`, kind, change))),
    );
    expect(apply([kinds.map(([original]) => original)])[0]).toMatchInlineSnapshot(`
      [
        "1929358807",
        "7700109238965152",
        "d920b582-988c-427d-a745-08a8e550f905",
        "k_zdq6hgzhswdvxn82578f1bwkxf",
        "Simon Fraser",
        "blake.walsh.dp09c10b65hrmpg9@example.com",
        "+33 6 39 98 90 64",
        "186 Ivy Drive, 75201 Dallas",
        "Juniper Knight Group",
        "1986-12-26",
        "1122.51",
        "192.0.2.50",
        "{"a":"Mason Marshall"}",
      ]
    `);
  });

  it('reads only what it needs, and writes every column', () => {
    const { read, write, apply } = mask(
      table([
        column('id', 'identifier', { type: INTEGER }),
        column('status', 'keep'),
        column('secret', 'leave_out'),
        column('old_name', 'blank', { nullable: false }),
        column('name', 'name'),
      ]),
    );
    expect(read).toEqual(['id', 'status', 'name']);
    expect(write).toEqual(['id', 'status', 'secret', 'old_name', 'name']);
    const [row] = apply([['5', 'paid', 'Nadia Benali']]);
    expect(Number(row?.[0])).toBeGreaterThanOrEqual(2 ** 30);
    expect(row?.slice(1, 4)).toEqual(['paid', null, '']);
    expect(row?.[4]).not.toContain('Nadia Benali');
  });

  it('keeps NULL and empty text as they are (FR-MSK-07)', () => {
    const kinds = ['name', 'email', 'phone', 'free_text', 'identifier', 'url'];
    const { apply } = mask(table(kinds.map((kind) => column(kind, kind))));
    expect(apply([kinds.map(() => null), kinds.map(() => '')])).toEqual([
      kinds.map(() => null),
      kinds.map(() => ''),
    ]);
    const spaces = mask(table([column('name', 'name')])).apply([['  ']]);
    expect(spaces).toEqual([['  ']]);
  });

  it('gives joined columns the same fakes, and others their own (FR-MSK-04)', () => {
    const ids = [['1'], ['2'], ['3']];
    const fakes = (name: string, change: Change = {}) =>
      mask(table([column('id', 'identifier', { type: INTEGER, key: { name }, ...change })])).apply(
        ids,
      );
    expect(fakes('customers')).toEqual(fakes('customers', { type: type('integer', 'int8') }));
    expect(fakes('customers')).not.toEqual(fakes('orders'));
    const wide = fakes('customers', { key: { name: 'customers', bits: 52 } });
    expect(wide.every(([id]) => Number(id) >= 2 ** 52)).toBe(true);
  });

  it('treats text keys as equal exactly when PostgreSQL does', () => {
    const fakes = (key: Partial<SharedKey>, values: string[]) =>
      mask(table([column('code', 'identifier', { key })]))
        .apply(values.map((value) => [value]))
        .flat();
    expect(new Set(fakes({}, ['Ab', 'ab', 'Ab '])).size).toBe(3);
    expect(new Set(fakes({ ignoreCase: true }, ['Ab', 'ab'])).size).toBe(1);
    expect(new Set(fakes({ ignoreEnd: true }, ['Ab', 'Ab  '])).size).toBe(1);
  });

  it('moves all dates of a row together, so their order stays', () => {
    const about: About = { columns: ['id'], name: 'orders', ignoreCase: false };
    const date = type('date', 'date');
    const { apply, read } = mask(
      table(
        [
          column('id', 'keep', { type: INTEGER }),
          column('ordered', 'date', { type: date }),
          column('paid', 'date', { type: type('date', 'timestamptz') }),
          column('valid', 'date', { type: { ...date, range: true } }),
        ],
        { about },
      ),
    );
    expect(read).toEqual(['id', 'ordered', 'paid', 'valid']);
    const rows = apply(
      Array.from({ length: 50 }, (_, i) => [
        String(i),
        '2024-03-01',
        '2024-03-04 10:00:00+00',
        '[2024-03-01,2024-03-31)',
      ]),
    );
    const day = (text: string) => Date.parse(text.slice(0, 10)) / 86_400_000;
    for (const [, ordered = '', paid = '', valid = ''] of rows) {
      expect(day(paid ?? '') - day(ordered ?? '')).toBe(3);
      expect(valid).toContain(`["${ordered ?? ''}",`);
    }
    expect(new Set(rows.map((row) => row[1])).size).toBeGreaterThan(20);
  });

  it('agrees on a person across tables if a column says who it is', () => {
    const about: About = { columns: ['person'], name: 'customers', ignoreCase: false };
    const fakes = (id: string) =>
      mask(
        table(
          [
            column(id, 'identifier', { type: INTEGER, key: { name: 'customers' } }),
            column('name', 'name', { options: { basedOn: id } }),
          ],
          { basedOn: new Map([[id, { ...about, columns: [id] }]]) },
        ),
      ).apply([
        ['7', 'Nadia Benali'],
        ['7', 'N. Benali'],
        [null, 'Nadia Benali'],
      ]);
    const rows = fakes('id');
    expect(rows[0]).toEqual(rows[1]);
    expect(rows[2]?.[1]).not.toBe(rows[0]?.[1]);
    expect(fakes('customer_id')).toEqual(rows);
  });

  it('masks inside arrays', () => {
    const { apply } = mask(
      table([
        column('emails', 'email', { type: { ...TEXT, array: true } }),
        column('ids', 'identifier', { type: { ...INTEGER, array: true } }),
      ]),
    );
    const [row, other] = apply([
      ['{{nadia@shop.example,NULL},{"a b",""}}', '[0:1]={1,2}'],
      [null, '{}'],
    ]);
    expect(row?.[0]).toMatch(
      /^\{\{"[a-z.]+[a-z0-9]{16}@example\.com",NULL\},\{"[a-z.]+[a-z0-9]{16}@example\.com",""\}\}$/,
    );
    expect(row?.[1]).toMatch(/^\[0:1\]=\{"\d{10}","\d{10}"\}$/);
    expect(other).toEqual([null, '{}']);
  });

  it('counts unique blanks across batches (BR-12)', () => {
    const { apply } = mask(
      table([column('code', 'leave_out', { nullable: false, unique: true }), column('x', 'keep')]),
    );
    expect(apply([['a'], ['b']])).toEqual([
      ['0', 'a'],
      ['1', 'b'],
    ]);
    expect(apply([['c']])).toEqual([['2', 'c']]);
  });

  it('puts a blank for JSON that has to be left out', () => {
    const json = type('json', 'jsonb');
    const { apply, losses } = mask(
      table([
        column('a', 'json', { type: json }),
        column('b', 'json', { type: json, nullable: false }),
        column('c', 'json', {
          type: json,
          options: { paths: { '$.id': { do: 'mask', kind: 'identifier' } } },
        }),
      ]),
      new Map([['a', new Set(['$.note'])]]),
    );
    expect(apply([['{', '{', '{"id":5}']])[0]?.slice(0, 2)).toEqual([null, '{}']);
    const [row] = apply([['{"note":"For Nadia","Nadia":1}', '{}', '{"id":5}']]);
    expect(row?.[0]).not.toContain('Nadia');
    expect(Number(/^\{"id":(\d+)\}$/.exec(row?.[2] ?? '')?.[1])).toBeGreaterThan(2 ** 52);
    expect(losses.get('a')).toEqual({ values: 1, keys: 1 });
  });

  it('fails without showing the value, and never falls back to it (BR-31, ADR-008)', () => {
    const cases: [MaskedColumn, string, string][] = [
      [column('id', 'identifier', { type: INTEGER }), '-736451982', 'outside the range'],
      [column('id', 'identifier', { type: type('uuid', 'uuid') }), 'CANARY', 'unknown form'],
      [column('born', 'date_of_birth', { type: type('date', 'date') }), 'CANARY', 'unknown form'],
      [column('price', 'amount', { type: type('number', 'numeric') }), 'CANARY', 'unknown form'],
      [column('list', 'name', { type: { ...TEXT, array: true } }), 'CANARY', 'unknown form'],
    ];
    for (const [one, value, why] of cases) {
      let caught: unknown;
      try {
        mask(table([one])).apply([[value]]);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ name: 'MaskError' });
      const { message, cause } = caught as Error;
      expect(message).toMatch(new RegExp(`^crm\\.customers\\.${one.name}: .*${why}`));
      expect(message).not.toContain(value);
      expect(cause).toBeUndefined();
    }
  });
});

describe('key groups (LLD 4 §2)', () => {
  const pair = (child: string, parent: string) => ({ child, parent });

  it('joins columns through links, in any order', () => {
    const groups = groupColumns([
      pair('lines.order', 'orders.id'),
      pair('orders.customer', 'customers.id'),
      pair('invoices.customer', 'customers.id'),
      pair('customers.referred_by', 'customers.id'),
    ]);
    expect(groups.get('invoices.customer')).toBe(groups.get('customers.referred_by'));
    expect(groups.get('customers.id')).toEqual({
      name: 'customers.id',
      members: ['customers.id', 'customers.referred_by', 'invoices.customer', 'orders.customer'],
    });
    expect(groups.get('lines.order')?.name).toBe('orders.id');
    expect(groups.get('customers.name')).toBeUndefined();
  });

  it('keeps the name of a group when another table joins it', () => {
    const before = groupColumns([pair('b.id', 'customers.id')]);
    const after = groupColumns([pair('a.id', 'b.id'), pair('b.id', 'customers.id')]);
    expect(after.get('b.id')?.name).toBe(before.get('b.id')?.name);
  });

  it('names a loop after its first column', () => {
    expect(groupColumns([pair('b', 'a'), pair('a', 'b')]).get('b')?.name).toBe('a');
  });
});
