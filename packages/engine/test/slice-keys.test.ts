import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { KeptRows, KeySet, OWNED, TOLD } from '../src/slice/index.ts';
import type { KeyKind, RowKey } from '../src/slice/index.ts';

const number = fc.oneof(
  fc.integer({ min: -50, max: 50 }).map(String),
  fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }).map(String),
);
const kinds: [string, KeyKind, number, fc.Arbitrary<RowKey>][] = [
  ['numbers', 'number', 1, fc.tuple(number)],
  ['uuids', 'uuid', 1, fc.tuple(fc.uuid())],
  ['text', 'text', 1, fc.tuple(fc.string({ unit: 'grapheme', maxLength: 5 }))],
  ['two columns', 'text', 2, fc.tuple(fc.string({ maxLength: 2 }), fc.string({ maxLength: 2 }))],
  ['two whole numbers', 'number', 2, fc.tuple(number, number)],
];

describe('the keys of a table', () => {
  it.each(kinds)('are like a set that keeps its order, for %s', async (_, kind, width, key) => {
    await fc.assert(
      fc.property(fc.array(key, { maxLength: 300 }), key, fc.nat(), (keys, other, seed) => {
        const set = new KeySet(kind, width, seed);
        const expected = new Map<string, number>();
        for (const one of keys) {
          const name = JSON.stringify(one);
          const isNew = !expected.has(name);
          if (isNew) expected.set(name, expected.size);
          expect(set.add(one)).toBe(isNew ? expected.size - 1 : -1);
        }
        expect(set.size).toBe(expected.size);
        for (const [name, position] of expected) {
          expect(JSON.stringify(set.at(position))).toBe(name);
          expect(set.find(JSON.parse(name) as RowKey)).toBe(position);
        }
        expect(set.has(other)).toBe(expected.has(JSON.stringify(other)));
      }),
    );
  });

  it('stay apart when only the border between two columns differs', () => {
    const set = new KeySet('text', 2, 1);
    expect([set.add(['a', 'bc']), set.add(['ab', 'c']), set.add(['a', 'bc'])]).toEqual([0, 1, -1]);
  });

  it('survive a number too large to be exact, with those before it', () => {
    const set = new KeySet('number', 1, 1);
    set.add(['7']);
    expect(set.has(['9007199254740993'])).toBe(false);
    expect(set.add(['9007199254740993'])).toBe(1);
    expect(set.add(['9007199254740992'])).toBe(2);
    expect([set.at(0), set.at(1), set.find(['7']), set.add(['7'])]).toEqual([
      ['7'],
      ['9007199254740993'],
      0,
      -1,
    ]);
  });

  it('survive a uuid not written as PostgreSQL writes it, with those before it', () => {
    const set = new KeySet('uuid', 1, 1);
    const first = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';
    const odd = 'FFFFFFFF-0000-4000-8000-000000000001';
    expect([set.add([first]), set.at(0)]).toEqual([0, [first]]);
    expect(set.has([odd])).toBe(false);
    expect(set.add([odd])).toBe(1);
    expect([set.at(0), set.at(1), set.find([first]), set.add([first])]).toEqual([
      [first],
      [odd],
      0,
      -1,
    ]);
  });

  it('can be many, and longer than a block', () => {
    const numbers = new KeySet('number', 1, 5);
    const texts = new KeySet('text', 1, 5);
    for (let i = 0; i < 200_000; i += 1) {
      numbers.add([String(i * 1024)]);
      texts.add([`key-${i}`]);
    }
    const long = 'x'.repeat(3_000_000);
    texts.add([long]);
    texts.add(['after']);
    expect([numbers.size, texts.size]).toEqual([200_000, 200_002]);
    expect(numbers.find([String(199_999 * 1024)])).toBe(199_999);
    expect(texts.find(['key-150000'])).toBe(150_000);
    expect(texts.at(200_000)).toEqual([long]);
    expect(texts.at(200_001)).toEqual(['after']);
  });
});

describe('kept rows', () => {
  it('say how much memory they hold, which grows with the keys and not more', () => {
    const numbers = new KeptRows('number', 1, 7);
    const uuids = new KeptRows('uuid', 1, 7);
    const empty = numbers.bytes;
    const KEYS = 250_000;
    for (let i = 0; i < KEYS; i += 1) {
      numbers.add([String(i)], OWNED);
      uuids.add([`00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`], OWNED);
    }
    expect(empty).toBeLessThan(1024);
    // LLD 3 §4: about 20 bytes for a number and 28 for a uuid, with room to grow.
    expect(numbers.bytes / KEYS).toBeGreaterThan(13);
    expect(numbers.bytes / KEYS).toBeLessThan(30);
    expect(uuids.bytes / KEYS).toBeGreaterThan(16);
    expect(uuids.bytes / KEYS).toBeLessThan(40);
  });

  it('can become owned later, once', () => {
    const rows = new KeptRows('number', 1, 1);
    expect(rows.add(['1'])).toBe(true);
    expect(rows.add(['2'], OWNED)).toBe(true);
    expect(rows.add(['1'], OWNED)).toBe(false);
    expect(rows.add(['1'], OWNED | TOLD)).toBe(false);
    expect(rows.add(['2'], 0)).toBe(false);
    expect(rows.add(['3'], TOLD)).toBe(true);

    expect([rows.size, rows.ownedSize]).toEqual([3, 2]);
    expect(rows.sliceOwned(0, 9)).toEqual([['2'], ['1']]);
    expect(rows.slice(0, 9)).toEqual([['1'], ['2'], ['3']]);
    expect(rows.slice(0, 9, OWNED)).toEqual([['3']]);
    expect(rows.slice(0, 9, TOLD)).toEqual([['2']]);
    expect(rows.slice(0, 9, OWNED | TOLD)).toEqual([]);
    expect([rows.owns(['1']), rows.owns(['3']), rows.owns(['4'])]).toEqual([true, false, false]);
  });
});
