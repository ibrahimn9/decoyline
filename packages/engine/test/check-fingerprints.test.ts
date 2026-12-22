import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { Fingerprints, TooManyOriginalsError } from '../src/check/fingerprints.ts';
import { fingerprinter, FingerprintSet, wordsFingerprinter } from '../src/check/hash.ts';
import { digitRuns, phoneForms, wordsOf } from '../src/check/texts.ts';
import type { MaskKind } from '../src/mask/index.ts';

const SEEDS = [123456789, 987654321] as const;
const knowing = (...originals: [MaskKind, string][]) => {
  const prints = new Fingerprints(1_000, SEEDS);
  for (const [kind, original] of originals) prints.collect(kind, original);
  return prints;
};

describe('the set of fingerprints', () => {
  it('knows what was added and nothing else', () => {
    const print = fingerprinter(SEEDS);
    const set = new FingerprintSet();
    for (let i = 0; i < 100_000; i += 1) set.add(print(`customer ${i}`));
    for (let i = 0; i < 100_000; i += 1) set.add(print(`customer ${i}`));
    expect(set.size).toBe(100_000);
    let wrong = 0;
    for (let i = 0; i < 100_000; i += 1) {
      if (!set.has(print(`customer ${i}`)) || set.has(print(`client ${i}`))) wrong += 1;
    }
    expect(wrong).toBe(0);
  });

  it('prints a run of words like the same words joined by spaces', async () => {
    const print = fingerprinter(SEEDS);
    const printWords = wordsFingerprinter(SEEDS);
    await fc.assert(
      fc.property(fc.array(fc.string(), { maxLength: 8 }), fc.nat(8), fc.nat(8), (words, a, b) => {
        const from = Math.min(a, b, words.length);
        const to = Math.min(Math.max(a, b), words.length);
        const joined = { ...print(words.slice(from, to).join(' ')) };
        expect({ ...printWords(words, from, to) }).toEqual(joined);
      }),
    );
  });

  it('gives other fingerprints with another secret number, in both halves', () => {
    const texts = Array.from({ length: 20_000 }, (_, i) => `${i}`);
    const halves = (seeds: readonly [number, number]) => {
      const print = fingerprinter(seeds);
      return texts.map((text) => ({ ...print(text) }));
    };
    const [one, other] = [halves(SEEDS), halves([SEEDS[0], 5])];
    const same = one.filter(({ high, low }, i) => high === other[i]?.high || low === other[i]?.low);
    expect(same.length).toBeLessThan(5);
    // 20,000 of 2^32: about 0.05 repeats in each half if it spreads well.
    expect(new Set(one.map(({ high }) => high)).size).toBeGreaterThan(19_997);
    expect(new Set(one.map(({ low }) => low)).size).toBeGreaterThan(19_997);
  });
});

describe('what the leak check recognises (LLD 5 §2)', () => {
  it.each<[MaskKind, string, string]>([
    ['email', 'Jane@Shop.test ', 'from <jane@shop.test>; thanks'],
    ['phone', '+33 1 99 11 47 11', 'call 01.99.11.47.11 today'],
    ['phone', '0199114711', 'on 2024-05-06 0033 1 99 11 47 11'],
    ['phone', '(212) 555-4711', '+1 212 555 4711'],
    ['card', '9999 9900 4711 0081', 'card:9999990047110081.'],
    ['iban', 'FR3399999999990047110081234', 'FR33 9999 9999 9900 4711 0081 234 is mine'],
    ['ip', '2a01:cb00::17', 'host 2a01:cb00::17 failed'],
    ['identifier', 'CUST-0017', '/customers/cust-0017/edit'],
    ['name', 'Jane Mary Canary', 'CANARY, Jane'],
    ['name', 'Li Na', 'we met Li Na there'],
    ['address', '12 rue des Lilas, 75002 Paris', 'au 12 rue des lilas'],
    ['free_text', 'She asked us to call her back', 'note: asked us to call her'],
  ])('finds a %s', (kind, original, text) => {
    const { name, other } = knowing([kind, original]).find(text);
    expect(name || other).toBe(true);
    expect(name).toBe(['name', 'address'].includes(kind));
  });

  it.each<[MaskKind, string, string]>([
    ['name', 'Jane', 'Jane'],
    ['name', 'Maria de la Cruz', 'le chat de la voisine'],
    ['address', 'Paris', 'Paris'],
    ['address', '12 rue de la Paix', 'la rue de la gare'],
    ['identifier', 'STANDARD', 'standard'],
    ['identifier', '2024', 'in 2024'],
    ['free_text', 'call her back', 'call her back'],
    ['card', '4242 4242 4242 4242', '4242424242424242'],
    ['phone', '06 39 98 12 34', '0639981234'],
    ['ip', '192.0.2.4', '192.0.2.4'],
  ])('doesn’t look for a %s that is everywhere or nobody’s', (kind, original, text) => {
    const prints = knowing([kind, original]);
    expect(prints.find(text)).toEqual({ name: false, other: false });
    expect(prints.collected.common).toBe(original.includes('de la') ? 0 : 1);
  });

  it('compares a value whose type holds no sentence only as a whole', () => {
    const uuid = '0c5e8a1f-3a3f-4a3c-8b1e-0a7c2e4d9f10';
    const prints = knowing(['phone', '+33 0 12 34 56 78'], ['identifier', uuid]);
    // The digits of this fake meet the phone number's by chance.
    const fake = '3301234-5678-4f3c-8b1e-0a7c2e4d9f10';
    expect(prints.find(fake).other).toBe(true);
    expect(prints.findWhole(fake).other).toBe(false);
    expect(prints.findWhole(` ${uuid.toUpperCase()}`).other).toBe(true);
  });

  it('counts what is too short, and refuses more than it can remember', () => {
    const prints = new Fingerprints(2, SEEDS);
    prints.collect('email', 'a@b');
    prints.collect('email', '   ');
    expect(prints.collected).toMatchObject({ short: 1, common: 0, fingerprints: 0 });
    prints.collect('email', 'one@x.io');
    prints.collect('email', 'two@x.io');
    prints.refuseIfTooMany();
    prints.collect('email', 'three@x.io');
    expect(() => {
      prints.refuseIfTooMany();
    }).toThrow(TooManyOriginalsError);
  });

  it('finds an email wherever it is in a sentence', async () => {
    const word = fc.stringMatching(/^[a-z]{1,8}$/);
    await fc.assert(
      fc.property(word, word, fc.array(word), fc.array(word), (user, host, before, after) => {
        const email = `${user}.x@${host}.test`;
        const text = [...before, `(${email.toUpperCase()}),`, ...after].join(' ');
        expect(knowing(['email', email]).find(text).other).toBe(true);
      }),
    );
  });

  it('reads numbers in time that grows with the text only', () => {
    const start = performance.now();
    expect([...digitRuns('1 '.repeat(200_000))].length).toBeGreaterThan(1);
    knowing(['email', 'a@b.test']).find('0-'.repeat(100_000));
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(phoneForms('12 34')).toEqual([]);
    expect(wordsOf(' «Été», O’Neil… ')).toEqual(['été', 'o’neil']);
  });
});
