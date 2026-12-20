import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import * as tests from '../src/detect/values.ts';
import { kindsInText } from '../src/detect/text.ts';

const { isCard, isCompany, isEmail, isFullName, isIban, isIp, isPhone, isSecret, isStreet, isUrl } =
  tests;

describe('value tests (LLD 2 §4)', () => {
  const cases: [string, (value: string) => boolean, string[], string[]][] = [
    [
      'email',
      isEmail,
      ['a@example.com', ' Jean.Dupont+x@mail.example.fr ', "o'neil@example.org", 'é@exämple.de'],
      ['a@b', 'a b@example.com', '@example.com', 'a@@example.com', 'a@example..com', 'example.com'],
    ],
    [
      'phone',
      isPhone,
      ['+33 6 12 34 56 78', '0612345678', '(555) 123-4567', '0049 30 1234567', '+1-555-010-0199'],
      ['2024-01-31', '31/01/2024', '12345678', '0.12345678', '1234', '+33', '2024-01-31 10'],
    ],
    [
      'card',
      isCard,
      ['4242424242424242', '4242 4242 4242 4242', '378282246310005'],
      ['4242424242424241', '0000000000000000', '424242', '4242x4242424242424'],
    ],
    [
      'iban',
      isIban,
      ['GB82 WEST 1234 5698 7654 32', 'fr1420041010050500013m02606', 'DE89370400440532013000'],
      ['GB82 WEST 1234 5698 7654 33', 'DE8937040044053201300', 'GB82', 'hello world iban'],
    ],
    [
      'ip',
      isIp,
      ['192.0.2.1', '10.0.0.0/8', '2001:db8::1', '::1', '2001:db8:0:0:0:0:0:1'],
      ['256.1.1.1', '1.2.3', '12:30:45', 'cafe', '2001:db8:::12345'],
    ],
    ['url', isUrl, ['https://example.com/a', 'www.example.com'], ['example', 'ftp', 'http://']],
    [
      'name',
      isFullName,
      ['Nadia Karim', 'Jean-Luc O’Neil', 'Ludwig van Beethoven', 'Élodie Dupont', 'J. Smith'],
      ['nadia karim', 'Room 12', 'Nadia', 'A very long sentence about it', ''],
    ],
    [
      'address',
      isStreet,
      ['12 rue des Lilas', '221b Baker Street', 'Hauptstraße 5', 'Calle Mayor, 3'],
      ['Baker Street', '12', 'Version 12'],
    ],
    ['company', isCompany, ['Invented GmbH', 'Dupont et Fils SARL'], ['GmbH', 'Invented']],
    [
      'secret',
      isSecret,
      ['$2b$12$abcdefghijklmnopqrstuv', 'f3a9c17be05d4286a1c9e7034bd85f62', 'sk_test_invented'],
      ['b0b1c2d3-0000-4000-8000-000000000001', 'administrator', 'a sentence of plain words 12', ''],
    ],
  ];

  it.each(cases)('%s', (_, test, accepted, refused) => {
    for (const value of accepted) expect(test(value), value).toBe(true);
    for (const value of refused) expect(test(value), value).toBe(false);
  });

  it('accepts every IBAN with a right checksum, and refuses a changed digit', async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^\d{18}$/), fc.integer({ min: 0, max: 17 }), (bban, at) => {
        const rest = Array.from(`${bban}131400`).reduce(
          (r, digit) => (r * 10 + Number(digit)) % 97,
          0,
        );
        const iban = `DE${String(98 - rest).padStart(2, '0')}${bban}`;
        expect(isIban(iban)).toBe(true);
        const changed = (Number(bban[at]) + 1) % 10;
        expect(isIban(`${iban.slice(0, 4 + at)}${changed}${iban.slice(5 + at)}`)).toBe(false);
      }),
    );
  });
});

describe('hostile values', () => {
  const pieces = [
    'a',
    '1',
    ' ',
    '@',
    '.',
    '-',
    "'",
    '(',
    '+',
    ':',
    '/',
    'A ',
    'a@',
    '1 ',
    '@a.',
    'Aa ',
    "' ",
    '1-',
    'GB82',
    '$2',
    'de ',
    'De ',
    '/*',
    '--',
    '\n',
    'é',
  ];
  const all = Object.entries(tests).filter(
    (entry): entry is [string, (value: string) => unknown] =>
      typeof entry[1] === 'function' && entry[0] !== 'LONGEST_VALUE',
  );

  it('takes time in proportion to the length (LLD 2 §4)', () => {
    const runs = [...all, ['kindsInText', kindsInText] as const];
    for (const [name, test] of runs) {
      for (const piece of pieces) {
        for (const end of ['', '!', '@', '1']) {
          const value = piece.repeat(200_000 / piece.length) + end;
          const start = performance.now();
          test(value);
          // Quadratic time on 200,000 characters would take minutes.
          expect(performance.now() - start, `${name} on ${JSON.stringify(piece)}`).toBeLessThan(
            2_000,
          );
        }
      }
    }
  }, 120_000);
});

describe('definition text (BR-14, ADR-017)', () => {
  it.each([
    ["CREATE VIEW v AS SELECT 'owner@example.com'::text", ['email']],
    ['-- call +33 6 12 34 56 78 first', ['phone']],
    ["CHECK (card <> '4242 4242 4242 4242')", ['card']],
    ['/* pays to GB82 WEST 1234 5698 7654 32 every month */', ['iban']],
    ["SELECT dblink('f3a9c17be05d4286a1c9e7034bd85f62')", ['secret']],
    ['raise notice $$mail owner@example.com$$', ['email']],
  ])('finds it in %s', (text, kinds) => {
    expect(kindsInText(text)).toEqual(expect.arrayContaining(kinds));
  });

  it.each([
    'CREATE INDEX orders_customer_id_created_at_2024_idx ON public.orders USING btree (customer_id)',
    "CHECK ((status = ANY (ARRAY['new'::text, 'paid'::text])))",
    "nextval('public.customers_id_seq'::regclass)",
    "CREATE TABLE p FOR VALUES FROM ('2024-01-01 00:00:00+00') TO ('2025-01-01 00:00:00+00')",
    'numeric(12,2) DEFAULT 0.00000000',
    'START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 CACHE 1',
  ])('finds nothing in %s', (text) => {
    expect(kindsInText(text)).toEqual([]);
  });
});
