import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { readMask } from '../src/mask/catalog.ts';
import { commonKeys, jsonFake, LONGEST_JSON, pathsToReview } from '../src/mask/json.ts';
import { Original } from '../src/original.ts';

/** Shows what each part was treated as. */
function maskOf(paths: Record<string, unknown>, sample: string[]) {
  const mask = readMask('json', { paths });
  if (mask.kind !== 'json') throw new Error('not json');
  const losses = { values: 0, keys: 0 };
  const fake = jsonFake(
    mask.paths,
    commonKeys(sample),
    {
      text: (text) => `T${text.length}`,
      amount: (text) => `${text.length}`,
      at: (path, _, isNumber) => ({ text: isNumber ? '7' : `at ${path}`, isNumber }),
    },
    losses,
  );
  return { fake, losses };
}

const three = (value: unknown) => Array.from({ length: 3 }, () => JSON.stringify(value));

describe('JSON (LLD 4 §4, BR-36)', () => {
  it('masks everything nobody reviewed, by its type', () => {
    const value = { name: 'Nadia', age: 41, ok: true, none: null, tags: ['a', { b: 'cc' }], e: '' };
    const { fake, losses } = maskOf({}, three(value));
    expect(JSON.parse(fake(JSON.stringify(value)) ?? '')).toEqual({
      name: 'T5',
      age: 2,
      ok: true,
      none: null,
      tags: ['T1', { b: 'T2' }],
      e: 'T0',
    });
    expect(losses).toEqual({ values: 0, keys: 0 });
  });

  it('follows the rule of each reviewed path (FR-COL-08)', () => {
    const { fake } = maskOf(
      {
        '$.status': { do: 'keep' },
        '$.total': { do: 'keep' },
        '$.contact.email': { do: 'mask', kind: 'email' },
        '$.contact.id': { do: 'mask', kind: 'identifier' },
        '$.items[*].label': { do: 'keep' },
        '$.items[*].note': { do: 'remove' },
      },
      [],
    );
    // No key is common here: those of reviewed paths stay all the same.
    expect(
      fake(
        JSON.stringify({
          status: 'paid',
          total: 12.5,
          contact: { email: 'nadia@shop.example', id: 12, phone: '06' },
          items: [{ label: 'Duck', note: 'For Nadia' }],
          other: 1,
        }),
      ),
    ).toBe(
      '{"status":"paid","total":12.5,"contact":{"email":"at $.contact.email","id":7},"items":[{"label":"Duck"}]}',
    );
  });

  it('keeps nothing below a kept path that turns out to hold more', () => {
    const sample = three({ status: { by: 'Nadia' } });
    const { fake } = maskOf({ '$.status': { do: 'keep' } }, sample);
    expect(fake('{"status":{"by":"Nadia"}}')).toBe('{"status":{"by":"T5"}}');
    expect(fake('{"status":["Nadia"]}')).toBe('{"status":["T5"]}');
  });

  it('leaves out keys that are not common at their place (ADR-021)', () => {
    const sample = Array.from({ length: 100 }, (_, i) =>
      JSON.stringify({ votes: { [`Person ${i}`]: i }, ...(i < 30 ? { some: 1 } : {}), all: 1 }),
    );
    expect(commonKeys(sample)).toEqual(new Set(['$.votes', '$.some', '$.all']));
    const { fake, losses } = maskOf({}, sample);
    expect(fake('{"votes":{"Nadia Benali":3},"all":1}')).toBe('{"votes":{},"all":1}');
    expect(losses).toEqual({ values: 0, keys: 1 });
    // Too few values to tell a field from a name.
    expect(commonKeys(['{"Nadia":1}', '{"Nadia":1}'])).toEqual(new Set());
  });

  it('lists common paths for review, and nothing below a rare key (FR-COL-08)', () => {
    const values = Array.from({ length: 100 }, (_, i) => ({
      contact: { email: `p${i}@shop.example`, 'home town': 'Lyon' },
      items: [{ n: i }, { n: 1.5 }],
      notes: i < 10 ? 'p1@shop.example' : 'none',
      ...(i < 5 ? { Nadia: { age: 41 } } : {}),
    }));
    const texts = [...values.map((value) => JSON.stringify(value)), '{"cut', '7'];
    expect(pathsToReview(texts.map((text) => new Original(text)))).toEqual([
      { path: '$', kind: null },
      { path: '$.contact.email', kind: 'email' },
      { path: '$.contact["home town"]', kind: null },
      { path: '$.items[*].n', kind: null },
      { path: '$.notes', kind: null },
    ]);
  });

  it('leaves out a whole value whose keys look like data', () => {
    const { fake, losses } = maskOf({}, three({ 'nadia@shop.example': 1, ok: { a: 1 } }));
    expect(fake('{"nadia@shop.example":1}')).toBeNull();
    expect(fake('{"ok":{"0612345678":1}}')).toBeNull();
    const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`k${i}`, i]));
    expect(fake(JSON.stringify(many))).toBeNull();
    expect(losses.values).toBe(3);
  });

  it('leaves out what it can’t read, and counts it', () => {
    const { fake, losses } = maskOf({}, []);
    expect(fake('{"a":')).toBeNull();
    expect(fake(JSON.stringify('x'.repeat(LONGEST_JSON)))).toBeNull();
    expect(fake(`${'['.repeat(30)}1${']'.repeat(30)}`)).toBeNull();
    expect(losses.values).toBe(3);
    const { fake: removed } = maskOf({ $: { do: 'remove' } }, []);
    expect(removed('"Nadia"')).toBeNull();
  });

  it('keeps every digit of a kept number, and works on single values', () => {
    const { fake } = maskOf({ '$.n': { do: 'keep' }, '$[*]': { do: 'keep' } }, []);
    expect(fake('{"n":12345678901234567890.10}')).toBe('{"n":12345678901234567890.10}');
    expect(fake('[1e400]')).toBe('[1e400]');
    expect(fake('"Nadia"')).toBe('"T5"');
    expect(fake('null')).toBe('null');
  });

  it('always writes valid JSON without a value of the original', async () => {
    const secret = fc.string({ unit: 'binary', minLength: 1 }).map((text) => `secret${text}`);
    await fc.assert(
      fc.property(
        fc.object({ key: fc.string({ unit: 'binary' }), values: [secret, fc.double()] }),
        (value) => {
          const text = JSON.stringify(value);
          const result = maskOf({}, [text, text, text]).fake(text);
          if (result === null) return;
          JSON.parse(result);
          expect(result).not.toContain('secret');
        },
      ),
    );
  });
});
