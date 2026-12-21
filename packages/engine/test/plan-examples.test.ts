import { describe, expect, it } from 'vitest';

import { exampleFakes } from '../src/plan/examples.ts';
import type { ColumnType, Family } from '../src/types.ts';

const type = (family: Family, base: string, change: Partial<ColumnType> = {}): ColumnType => ({
  family,
  base,
  modifier: -1,
  array: false,
  range: false,
  problem: null,
  ...change,
});
const column = (name: string, is: ColumnType, kind: 'name' | 'email' | null = null) => ({
  name,
  type: is,
  nullable: true,
  unique: false,
  generated: false,
  suggestion: { kind },
});
const FRANCE = { language: 'fr', country: 'FR' } as const;
const TEXT = type('text', 'text');

describe('examples of fakes (FR-COL-07, ADR-027)', () => {
  it('has one for each kind that fits, except those with nothing to show', () => {
    const examples = exampleFakes(column('email', TEXT, 'email'), FRANCE);
    expect(Object.keys(examples).sort()).toEqual([
      'address',
      'card',
      'company',
      'email',
      'free_text',
      'iban',
      'identifier',
      'ip',
      'name',
      'phone',
      'url',
    ]);
    expect(examples.email).toMatch(/^[a-z.]+\.[a-z0-9]+@example\.com$/);
    expect(examples.name).toMatch(/^\p{L}+ \p{L}+/u);
  });

  it('gives the same example each time, and follows the proposed options', () => {
    const last = exampleFakes(column('last_name', TEXT, 'name'), FRANCE);
    expect(exampleFakes(column('last_name', TEXT, 'name'), FRANCE)).toEqual(last);
    expect(last.name).not.toContain(' ');
  });

  it('writes a value of the column’s own type', () => {
    expect(exampleFakes(column('id', type('integer', 'int4')), FRANCE)).toEqual({
      identifier: expect.stringMatching(/^\d+$/) as string,
      amount: expect.stringMatching(/^\d+$/) as string,
    });
    expect(exampleFakes(column('born', type('date', 'date')), FRANCE)).toEqual({
      date_of_birth: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) as string,
      date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) as string,
    });
    const list = exampleFakes(column('mails', type('text', 'text', { array: true })), FRANCE);
    expect(list.email).toMatch(/^\{.*@example\.com"?\}$/);
  });

  it('has none where only a blank fits, and leaves out a kind that has no room', () => {
    expect(exampleFakes(column('ok', type('boolean', 'bool')), FRANCE)).toEqual({});
    expect(exampleFakes({ ...column('email', TEXT, 'email'), generated: true }, FRANCE)).toEqual(
      {},
    );
    const short = exampleFakes(column('code', type('text', 'varchar', { modifier: 7 })), FRANCE);
    expect(short).not.toHaveProperty('iban');
    for (const fake of Object.values(short)) expect(fake.length).toBeLessThanOrEqual(3);
  });
});
