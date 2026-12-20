import { describe, expect, it } from 'vitest';

import { masksFor, readMask, suggestMask } from '../src/mask/catalog.ts';
import { readPath, writePath } from '../src/mask/path.ts';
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

describe('masks a column can have (FR-MSK-01, FR-MSK-05)', () => {
  it('reads a decision and fills in what is usual', () => {
    expect(readMask('name', {})).toEqual({ kind: 'name', part: 'full', basedOn: null });
    expect(readMask('email', { basedOn: 'id' })).toEqual({ kind: 'email', basedOn: 'id' });
    expect(readMask('phone', { format: 'undialable' })).toMatchObject({ format: 'undialable' });
    expect(readMask('card', {})).toMatchObject({ valid: false });
  });

  it.each([
    ['secret', {}],
    ['constructor', {}],
    ['email', { domain: 'real.example' }],
    ['company', { basedOn: 'id' }],
    ['name', { basedOn: 7 }],
    ['name', { part: 'middle' }],
    ['phone', { format: 'DE' }],
    ['card', { valid: 'yes' }],
    ['json', { paths: ['$.a'] }],
    ['json', { paths: { 'a.b': { do: 'keep' } } }],
    ['json', { paths: { '$.a': { do: 'keep', kind: 'email' } } }],
    ['json', { paths: { '$.a': { do: 'mask', kind: 'json' } } }],
    ['json', { paths: { '$.a': { do: 'mask' } } }],
    ['json', { paths: { '$.a': { do: 'mask', kind: 'name', basedOn: 'id' } } }],
    ['json', { paths: { '$.a': { do: 'copy' } } }],
    ['json', { paths: { '$["nadia@shop.example"].a': { do: 'keep' } } }],
  ])('refuses what it doesn’t know: %s %j', (kind, options) => {
    expect(() => readMask(kind, options)).toThrow(
      expect.objectContaining({ name: 'InvalidMaskError' }) as Error,
    );
  });

  it('reads rules for paths of JSON (FR-COL-08)', () => {
    const mask = readMask('json', {
      paths: {
        '$.status': { do: 'keep' },
        '$["contact"].email': { do: 'mask', kind: 'email' },
        '$.items[*]["odd key"]': { do: 'remove' },
      },
    });
    expect(mask.kind === 'json' && [...mask.paths]).toEqual([
      ['$.status', { do: 'keep' }],
      ['$.contact.email', { do: 'mask', mask: { kind: 'email' } }],
      ['$.items[*]["odd key"]', { do: 'remove' }],
    ]);
  });

  it('writes a path so that it can be read back', () => {
    for (const path of [[], ['a'], ['a.b', null, 'c"]['], [null, null, ''], ['é', '0', '*']]) {
      expect(readPath(writePath(path))).toEqual(path);
    }
    for (const wrong of ['', 'a', '$a', '$.', '$.a b', '$[0]', '$["a]', '$["\\x"]', '$.a ']) {
      expect(readPath(wrong)).toBeNull();
    }
  });

  it('offers only what fits the type', () => {
    expect(masksFor(type('text', 'varchar'))).toContain('email');
    expect(masksFor(type('integer', 'int4'))).toEqual(['identifier', 'amount', 'blank']);
    expect(masksFor(type('integer', 'int2'))).not.toContain('identifier');
    expect(masksFor(type('date', 'date', { range: true }))).toEqual(['date', 'blank']);
    expect(masksFor(type('number', 'numeric', { range: true }))).toEqual(['blank']);
    expect(masksFor(type('text', 'ltree'))).toEqual(['blank']);
    expect(masksFor(type('network', 'macaddr'))).toEqual(['identifier', 'blank']);
    expect(masksFor(type('other', 'x', { problem: 'unknown type' }))).toEqual([]);
  });

  it('turns a suggestion into a mask that fits', () => {
    const text = type('text', 'text');
    expect(suggestMask('name', 'first_name', text)).toEqual({
      kind: 'name',
      options: { part: 'first' },
    });
    expect(suggestMask('address', 'zip', text)).toMatchObject({ options: { part: 'postcode' } });
    expect(suggestMask('phone', 'phone', type('integer', 'int8'))?.kind).toBe('identifier');
    expect(suggestMask('date_of_birth', 'born', text)?.kind).toBe('free_text');
    expect(suggestMask('name', 'owner', type('binary', 'bytea'))?.kind).toBe('blank');
    expect(suggestMask('secret', 'password', text)).toBeNull();
    expect(suggestMask('plain', 'status', text)).toBeNull();
  });
});
