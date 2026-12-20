import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { isCard, isEmail, isIban, isIp, isUrl } from '../src/detect/values.ts';
import { readMask } from '../src/mask/catalog.ts';
import type { TextMask } from '../src/mask/catalog.ts';
import { leastRoom, textFake } from '../src/mask/fakes.ts';
import type { MaskSettings } from '../src/mask/fakes.ts';
import { deriveKey, digestWith } from '../src/mask/keys.ts';
import { EXAMPLE_IBANS, LANGUAGES, LISTS, TEST_CARDS } from '../src/mask/lists.ts';

const MASTER = Buffer.alloc(32, 7);
const FRANCE: MaskSettings = { language: 'fr', country: 'FR' };

interface Setup {
  options?: Record<string, unknown>;
  room?: number;
  settings?: MaskSettings;
  master?: Buffer;
}

function fakeOf(kind: string, setup: Setup = {}) {
  const { options = {}, room = Infinity, settings = FRANCE, master = MASTER } = setup;
  const make = textFake(readMask(kind, options) as TextMask, {
    settings,
    room,
    digest: (label) => digestWith(deriveKey(master, `fake:${label}`)),
  });
  return (original: string, about: string | null = null) => make(original, about);
}

const text = fc.string({ unit: 'binary', minLength: 1, maxLength: 60 });
const characters = (value: string) => Array.from(value).length;

const KINDS: [string, Record<string, unknown>][] = [
  ['name', {}],
  ['name', { part: 'first' }],
  ['name', { part: 'last' }],
  ['email', {}],
  ['phone', {}],
  ['phone', { format: 'US' }],
  ['phone', { format: 'undialable' }],
  ['address', {}],
  ['address', { part: 'street' }],
  ['address', { part: 'postcode' }],
  ['address', { part: 'city' }],
  ['company', {}],
  ['card', {}],
  ['card', { valid: true }],
  ['iban', {}],
  ['iban', { valid: true }],
  ['ip', {}],
  ['ip', { version: 6 }],
  ['url', {}],
  ['identifier', {}],
  ['free_text', {}],
];

describe.each(KINDS)('every fake: %s %j', (kind, options) => {
  it('fits, is never its own original, and is the same every time', async () => {
    const least = leastRoom(readMask(kind, options) as TextMask);
    await fc.assert(
      fc.property(
        text,
        fc.integer({ min: least, max: least + 60 }),
        fc.constantFrom(...LANGUAGES),
        fc.constantFrom('FR', 'US', 'MA', null),
        (original, room, language, country) => {
          const setup = { options, room, settings: { language, country } };
          const fake = fakeOf(kind, setup)(original);
          expect(characters(fake)).toBeLessThanOrEqual(room);
          expect(fake.trim()).not.toBe('');
          expect(fake.trim().toLowerCase()).not.toBe(original.trim().toLowerCase());
          expect(fake).not.toMatch(/\uFFFD|undefined|NaN/);
          expect(fakeOf(kind, setup)(original)).toBe(fake);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('changes with the key (FR-MSK-09)', () => {
    const originals = Array.from({ length: 40 }, (_, i) => `Nadia Benali ${i}`);
    const one = originals.map((original) => fakeOf(kind, { options })(original));
    const master = Buffer.alloc(32, 8);
    const other = originals.map((original) => fakeOf(kind, { options, master })(original));
    const same = one.filter((fake, i) => fake === other[i]).length;
    expect(same).toBeLessThan(20);
  });
});

describe('fakes by kind (LLD 4 §3)', () => {
  it('gives the same fakes on every machine (NFR-COR-02)', () => {
    expect(KINDS.map(([kind, options]) => fakeOf(kind, { options })('Nadia Benali')))
      .toMatchInlineSnapshot(`
      [
        "Ariane Laurent",
        "Ariane",
        "Laurent",
        "nicolas.paris.4270s5zh5thp6qwz@example.com",
        "0353016268",
        "2135550168",
        "+899226038143064584",
        "50 rue des Cyprès, 57000 Metz",
        "50 rue des Cyprès",
        "57000",
        "Metz",
        "Hêtres Carre SARL",
        "4000002416857600",
        "5105105105105100",
        "FR3592192693271814369631256",
        "IT60X0542811101000000123456",
        "192.0.2.198",
        "2001:db8:76d0:af:3c1e:9837:bfce:61d8",
        "https://example.com/rfbyrpv6dpm53vnm",
        "k_xws1gmphb3r0pp8xk0mtvyd4ep",
        "La livraison",
      ]
    `);
  });

  it('ignores spaces around a value and the case of emails (BR-30)', () => {
    expect(fakeOf('name')(' Nadia Benali ')).toBe(fakeOf('name')('Nadia Benali'));
    expect(fakeOf('email')(' Nadia@Shop.example')).toBe(fakeOf('email')('nadia@shop.example'));
  });

  it('makes emails at example.com only, 10,000 without a duplicate (BR-33, FR-MSK-03)', () => {
    const fake = fakeOf('email');
    const fakes = Array.from({ length: 10_000 }, (_, i) => fake(`customer${i}@shop.example`));
    expect(new Set(fakes).size).toBe(10_000);
    expect(fakes.filter((one) => !/^[a-z]+\.[a-z]+\.[a-z0-9]{16}@example\.com$/.test(one))).toEqual(
      [],
    );
    expect(fakes.every(isEmail)).toBe(true);
    const arabic = fakeOf('email', { settings: { language: 'ar', country: 'MA' } })('x@y.example');
    expect(arabic).toMatch(/^[a-z]+\.[a-z]+\.[a-z0-9]{16}@example\.com$/);
    // Names are cut first, then the code.
    expect(fakeOf('email', { room: 32 })('x@y.example')).toMatch(
      /^[a-z.]{1,4}[a-z0-9]{16}@example/,
    );
    expect(fakeOf('email', { room: 20 })('x@y.example')).toMatch(/^[a-z0-9]{8}@example\.com$/);
  });

  it('gives one person the same name everywhere if a column says who it is', () => {
    const name = fakeOf('name')('Nadia Benali', '42');
    const first = fakeOf('name', { options: { part: 'first' } })('Nadia', '42');
    const last = fakeOf('name', { options: { part: 'last' } })('Benali', '42');
    expect(`${first} ${last}`).toBe(name);
    const email = fakeOf('email')('nadia@shop.example', '42');
    const letters = (value: string) =>
      value
        .normalize('NFD')
        .toLowerCase()
        .replace(/[^a-z]/g, '');
    expect(email.startsWith(`${letters(first)}.${letters(last)}.`)).toBe(true);
    // The code comes from the address itself, so two addresses of one person stay different.
    expect(fakeOf('email')('work@shop.example', '42')).not.toBe(email);
  });

  it('gives one place a postcode and a city that belong together', () => {
    for (let id = 0; id < 50; id += 1) {
      const postcode = fakeOf('address', { options: { part: 'postcode' } })('x', String(id));
      const city = fakeOf('address', { options: { part: 'city' } })('y', String(id));
      expect(LISTS.fr.places).toContainEqual([postcode, city]);
      expect(fakeOf('address')('z', String(id))).toContain(`${postcode} ${city}`);
    }
  });

  const FICTION = /^(019900|026191|035301|046571|053649|063998)\d{4}$/;

  it('uses only numbers reserved for fiction, in the layout of the original (BR-33)', () => {
    const fake = fakeOf('phone');
    expect(fake('06 12 34 56 78')).toMatch(/^06 39 98 \d\d \d\d$/);
    expect(fake('01.42.34.56.78')).toMatch(/^0\d\.\d\d\.\d\d\.\d\d\.\d\d$/);
    expect(fake('+33 6 12 34 56 78')).toMatch(/^\+33 6 39 98 \d\d \d\d$/);
    expect(fake('0033612345678')).toMatch(/^003363998\d{4}$/);
    expect(fake('+33 (0)6 12 34 56 78')).toMatch(/^\+3363998\d{4}$/);
    const national = (value: string) => value.replace(/\D/g, '').replace(/^(00)?33/, '0');
    const all = ['0612345678', '+33 6 12 34 56 78', '0033612345678'].map((one) =>
      national(fake(one)),
    );
    expect(new Set(all).size).toBe(1);
    for (let i = 0; i < 2_000; i += 1) {
      const number = `0${1 + (i % 9)}${String(i * 49_999).padStart(8, '0')}`;
      expect(fake(number)).toMatch(FICTION);
    }
  });

  it('knows American numbers, and makes up a country for all others', () => {
    const america = fakeOf('phone', { settings: { language: 'en', country: 'US' } });
    expect(america('(212) 736-5000')).toMatch(/^\(\d{3}\) 555-01\d\d$/);
    expect(america('1-212-736-5000')).toMatch(/^1-\d{3}-555-01\d\d$/);
    expect(america('+33612345678')).toMatch(/^\+3363998\d{4}$/);
    expect(fakeOf('phone')('+1 212 736 5000')).toMatch(/^\+1 \d{3} 555 01\d\d$/);
    expect(fakeOf('phone')('+49 30 901820')).toMatch(/^\+899\d{15}$/);
    const unknown = fakeOf('phone', { settings: { language: 'en', country: null } });
    expect(unknown('0612345678')).toMatch(/^\+899\d{15}$/);
  });

  it('never carries other text of a phone, card or IBAN column along', () => {
    expect(fakeOf('phone')('Nadia: 06 12 34 56 78')).toMatch(/^\d{10}$/);
    expect(fakeOf('card')('Nadia 4111 1111 1111 1111')).toMatch(/^\d{16}$/);
    expect(fakeOf('iban')('Nadia 06 12')).toMatch(/^FR\d{25}$/);
  });

  it('makes cards and accounts that every check refuses, unless a reviewer asks otherwise', () => {
    for (let i = 0; i < 500; i += 1) {
      const card = fakeOf('card')(`4970 1012 3412 ${String(i).padStart(4, '0')}`);
      expect(card).toMatch(/^4000 00\d\d \d{4} \d{4}$/);
      expect(isCard(card)).toBe(false);
      const iban = fakeOf('iban')(`FR76 3000 6000 0112 3456 7890 ${String(i).padStart(3, '0')}`);
      expect(iban).toMatch(/^FR\d\d( \d{4}){5} \d{3}$/);
      expect(isIban(iban)).toBe(false);
    }
    const valid = { options: { valid: true } };
    expect(isCard(fakeOf('card', valid)('4970101234567890'))).toBe(true);
    expect(fakeOf('iban', valid)('DE00 1234')).toBe('DE89370400440532013000');
    expect(TEST_CARDS.filter((one) => !isCard(one))).toEqual([]);
    expect(EXAMPLE_IBANS.filter((one) => !isIban(one))).toEqual([]);
  });

  it('uses addresses kept for documentation', () => {
    expect(fakeOf('ip')('10.1.2.3/24')).toMatch(/^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$/);
    expect(fakeOf('ip')('fe80::1')).toMatch(/^2001:db8(:[0-9a-f]{1,4}){6}$/);
    expect(isIp(fakeOf('ip')('fe80::1'))).toBe(true);
    expect(isUrl(fakeOf('url')('https://nadia.example/me'))).toBe(true);
    expect(fakeOf('url')('x')).toMatch(/^https:\/\/example\.com\/[a-z0-9]{16}$/);
  });

  it('replaces free text with neutral text of the same length (BR-35)', () => {
    for (const length of [1, 5, 30, 200, 5_000, 100_000]) {
      const fake = fakeOf('free_text')('é'.repeat(length));
      expect(fake).toHaveLength(length);
      expect(fake).toBe(fake.trim());
    }
    expect(fakeOf('free_text')('🦆🦆🦆')).toHaveLength(3);
  });

  it('keeps text keys different, also those that differ by a space', () => {
    const fake = fakeOf('identifier');
    expect(fake('A1')).toMatch(/^k_[a-z0-9]{26}$/);
    expect(new Set(['A1', 'a1', 'A1 ', ' A1'].map((key) => fake(key))).size).toBe(4);
    expect(fakeOf('identifier', { room: 12 })('A1')).toMatch(/^k_[a-z0-9]{10}$/);
    expect(fakeOf('identifier', { room: 3 })('A1')).toMatch(/^[a-z0-9]{3}$/);
  });
});

describe('word lists (FR-MSK-08)', () => {
  it.each(LANGUAGES)('%s: enough words, none twice, each with letters for an email', (language) => {
    const { first, last, nature, places, sentences } = LISTS[language];
    for (const names of [first, last]) {
      expect(names.length).toBeGreaterThan(80);
      expect(new Set(names.map((name) => name.text)).size).toBe(names.length);
      expect(names.filter((name) => !/^[a-z]{2,15}$/.test(name.latin))).toEqual([]);
      expect(names.filter((name) => /[_\d]/.test(name.text) || name.text === '')).toEqual([]);
    }
    expect(nature).toHaveLength(40);
    expect(sentences).toHaveLength(20);
    expect(places.filter(([postcode, city]) => !/^\d{5}$/.test(postcode) || city === '')).toEqual(
      [],
    );
  });
});
