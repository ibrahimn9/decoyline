import { FF1 } from '@noble/ciphers/ff1.js';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { numberPermutation, uuidPermutation } from '../src/mask/ff1.ts';

const DIGITS = '0123456789abcdefghijklmnopqrstuvwxyz';
const KEY = '2b7e151628aed2a6abf7158809cf4f3cef4359d8d580aa4f7f036d6f04fc6a94';

/** FF1samples.pdf of NIST. Key length in hexadecimal digits, radix, tweak, text, result. */
const NIST: [number, number, string, string, string][] = [
  [32, 10, '', '0123456789', '2433477484'],
  [32, 10, '39383736353433323130', '0123456789', '6124200773'],
  [32, 36, '3737373770717273373737', '0123456789abcdefghi', 'a9tv40mll9kdu509eum'],
  [48, 10, '', '0123456789', '2830668132'],
  [48, 10, '39383736353433323130', '0123456789', '2496655549'],
  [48, 36, '3737373770717273373737', '0123456789abcdefghi', 'xbj3kv35jrawxv32ysr'],
  [64, 10, '', '0123456789', '6657667009'],
  [64, 10, '39383736353433323130', '0123456789', '1001623463'],
  [64, 36, '3737373770717273373737', '0123456789abcdefghi', 'xs8a0azh2avyalyzuwd'],
];

const key = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((bytes) => Buffer.from(bytes));

/** The audited library, one value at a time. */
function reference(master: Buffer, value: bigint, bits: number): bigint {
  const digits = Array.from({ length: bits }, (_, i) =>
    Number((value >> BigInt(bits - 1 - i)) & 1n),
  );
  return FF1(2, master)
    .encrypt(digits)
    .reduce((sum, bit) => sum * 2n + BigInt(bit), 0n);
}

/** The 122 bits of a UUID that aren't its version or variant. */
function freeBits(uuid: Buffer): bigint {
  const bits = [...uuid].map((byte) => byte.toString(2).padStart(8, '0')).join('');
  return BigInt(`0b${bits.slice(0, 48)}${bits.slice(52, 64)}${bits.slice(66)}`);
}

describe('FF1 (ADR-006, NFR-COR-04)', () => {
  it.each(NIST)('the library we compare with matches NIST: %i, radix %i, %s', (...sample) => {
    const [length, radix, tweak, text, result] = sample;
    const cipher = FF1(radix, Buffer.from(KEY.slice(0, length), 'hex'), Buffer.from(tweak, 'hex'));
    const encrypted = cipher.encrypt(Array.from(text, (digit) => DIGITS.indexOf(digit)));
    expect(encrypted.map((digit) => DIGITS[digit]).join('')).toBe(result);
  });

  it.each([30, 52] as const)('remaps numbers of %i bits like the library', async (bits) => {
    const most = 2 ** bits - 1;
    const value = fc.oneof(
      fc.maxSafeInteger().map((n) => Math.abs(n) % (most + 1)),
      fc.constantFrom(0, 1, most),
    );
    await fc.assert(
      fc.property(key, fc.array(value, { maxLength: 8 }), (master, values) => {
        const expected = values.map((one) => Number(reference(master, BigInt(one), bits)));
        expect([...numberPermutation(master, bits)(Float64Array.from(values))]).toEqual(expected);
      }),
    );
  });

  it('remaps UUIDs like the library, and keeps their version and variant', async () => {
    const uuid = fc.uint8Array({ minLength: 16, maxLength: 16 }).map((bytes) => Buffer.from(bytes));
    await fc.assert(
      fc.property(key, fc.array(uuid, { minLength: 1, maxLength: 6 }), (master, uuids) => {
        const before = Buffer.concat(uuids);
        const results = uuidPermutation(master)(before);
        expect(before).toEqual(Buffer.concat(uuids));
        for (const [i, original] of uuids.entries()) {
          const result = results.subarray(i * 16, i * 16 + 16);
          expect(freeBits(result)).toBe(reference(master, freeBits(original), 122));
          expect((result[6] ?? 0) >> 4).toBe((original[6] ?? 0) >> 4);
          expect((result[8] ?? 0) >> 6).toBe((original[8] ?? 0) >> 6);
        }
      }),
    );
  });

  it('refuses a number outside its range, without saying which', () => {
    const remap = numberPermutation(Buffer.alloc(32), 30);
    for (const wrong of [-1, 2 ** 30, 1.5, NaN]) {
      expect(() => remap(Float64Array.of(1, wrong))).toThrow(
        /^a key is outside the range that can be remapped$/,
      );
    }
    expect(() => numberPermutation(Buffer.alloc(16), 30)).toThrow('32 bytes');
  });

  it('gives no duplicate in 10 million keys', () => {
    const remap = numberPermutation(Buffer.from(KEY, 'hex'), 30);
    const seen = new Uint8Array(2 ** 27);
    const batch = 100_000;
    let duplicates = 0;
    for (let from = 0; from < 10_000_000; from += batch) {
      for (const value of remap(Float64Array.from({ length: batch }, (_, i) => from + i))) {
        const bit = 1 << (value & 7);
        const at = value >>> 3;
        if (((seen[at] ?? 0) & bit) !== 0) duplicates += 1;
        seen[at] = (seen[at] ?? 0) | bit;
      }
    }
    expect(duplicates).toBe(0);
  }, 60_000);
});
