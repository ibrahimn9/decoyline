import { createCipheriv } from 'node:crypto';

import { MaskError } from './error.ts';

/**
 * FF1 of NIST SP 800-38G with AES-256, radix 2 and an empty tweak (ADR-006). It turns a number into
 * another one of the same size, and never two into the same.
 *
 * With halves of at most 8 bytes, the second block of every round is the only one that changes. So
 * a round of a whole batch is one call to AES. The names follow the standard: A and B are the
 * halves, P and Q the two blocks.
 */

const BLOCK = 16;
const ROUNDS = 10;

type Encrypt = (blocks: Buffer) => Buffer;

function aes(key: Buffer): Encrypt {
  if (key.length !== 32) throw new Error('a masking key has 32 bytes');
  const cipher = createCipheriv('aes-256-ecb', key, null);
  cipher.setAutoPadding(false);
  return (blocks) => cipher.update(blocks);
}

/** The first block, encrypted. It depends only on the size of the numbers. */
const firstBlock = (encrypt: Encrypt, bits: number): Buffer =>
  Buffer.from(
    encrypt(Buffer.from([1, 2, 1, 0, 0, 2, ROUNDS, bits / 2, 0, 0, 0, bits, 0, 0, 0, 0])),
  );

/** Numbers of 30 or 52 bits: what `integer` and `bigint` keys use. */
export type NumberBits = 30 | 52;

/** Remaps whole numbers from 0 to 2^bits - 1, in the same range. */
export function numberPermutation(
  key: Buffer,
  bits: NumberBits,
): (values: Float64Array) => Float64Array {
  const encrypt = aes(key);
  const first = firstBlock(encrypt, bits);
  const firstEnd = first.readUInt32BE(12);
  const half = 2 ** (bits / 2);
  const halfBytes = Math.ceil(bits / 16);

  return (values) => {
    const size = values.length;
    let a = new Uint32Array(size);
    let b = new Uint32Array(size);
    for (let i = 0; i < size; i += 1) {
      const value = values[i] ?? NaN;
      if (!Number.isSafeInteger(value) || value < 0 || value >= half * half) {
        throw new MaskError('a key is outside the range that can be remapped');
      }
      a[i] = Math.floor(value / half);
      b[i] = value % half;
    }
    const blocks = Buffer.allocUnsafe(size * BLOCK);
    for (let i = 0; i < size; i += 1) first.copy(blocks, i * BLOCK);
    for (let round = 0; round < ROUNDS; round += 1) {
      // Q ends with the round's number and B, B in 2 or 4 bytes.
      for (let i = 0; i < size; i += 1) {
        const at = i * BLOCK;
        if (halfBytes === 4) {
          blocks[at + 11] = (first[11] ?? 0) ^ round;
          blocks.writeUInt32BE((firstEnd ^ (b[i] ?? 0)) >>> 0, at + 12);
        } else {
          blocks.writeUInt32BE((firstEnd ^ ((round << 16) | (b[i] ?? 0))) >>> 0, at + 12);
        }
      }
      const output = encrypt(blocks);
      // The standard takes 8 bytes, modulo the size of a half: only the last four matter.
      for (let i = 0; i < size; i += 1) {
        a[i] = ((a[i] ?? 0) + (output.readUInt32BE(i * BLOCK + 4) % half)) % half;
      }
      [a, b] = [b, a];
    }
    return Float64Array.from(values, (_, i) => (a[i] ?? 0) * half + (b[i] ?? 0));
  };
}

const HIGH = 2 ** 29;
const LOW = 2 ** 32;

/**
 * Remaps UUIDs, 16 bytes each, one after another. The version and the variant stay, so the result
 * is as valid as the original; the other 122 bits are one number.
 */
export function uuidPermutation(key: Buffer): (uuids: Buffer) => Buffer {
  const encrypt = aes(key);
  const first = firstBlock(encrypt, 122);
  const firstHigh = first.readUInt32BE(8);
  const firstLow = first.readUInt32BE(12);

  return (uuids) => {
    const size = uuids.length / BLOCK;
    // Each half has 61 bits: 29 in `high` and 32 in `low`.
    let aHigh = new Uint32Array(size);
    let aLow = new Uint32Array(size);
    let bHigh = new Uint32Array(size);
    let bLow = new Uint32Array(size);
    for (let i = 0; i < size; i += 1) {
      const at = i * BLOCK;
      const [w0, w1, w2, w3] = [0, 4, 8, 12].map((n) => uuids.readUInt32BE(at + n)) as Words;
      // All 122 bits in order: w0, w1 without its version, w2 without its variant, w3.
      const middle = ((w1 >>> 16) << 12) | (w1 & 0xfff);
      const third = w2 & 0x3fffffff;
      // 32 + 28 + 1 bits for A, 29 + 32 for B.
      aHigh[i] = w0 >>> 3;
      aLow[i] = (((w0 & 7) << 29) | (middle << 1) | (third >>> 29)) >>> 0;
      bHigh[i] = third & 0x1fffffff;
      bLow[i] = w3;
    }
    const blocks = Buffer.allocUnsafe(size * BLOCK);
    for (let i = 0; i < size; i += 1) first.copy(blocks, i * BLOCK);
    for (let round = 0; round < ROUNDS; round += 1) {
      for (let i = 0; i < size; i += 1) {
        const at = i * BLOCK;
        blocks[at + 7] = (first[7] ?? 0) ^ round;
        blocks.writeUInt32BE((firstHigh ^ (bHigh[i] ?? 0)) >>> 0, at + 8);
        blocks.writeUInt32BE((firstLow ^ (bLow[i] ?? 0)) >>> 0, at + 12);
      }
      const output = encrypt(blocks);
      // Here the standard takes 12 bytes, modulo 2^61: the last eight matter.
      for (let i = 0; i < size; i += 1) {
        const low = (aLow[i] ?? 0) + output.readUInt32BE(i * BLOCK + 8);
        const carry = low >= LOW ? 1 : 0;
        const high = (aHigh[i] ?? 0) + (output.readUInt32BE(i * BLOCK + 4) % HIGH) + carry;
        aLow[i] = low % LOW;
        aHigh[i] = high % HIGH;
      }
      [aHigh, bHigh] = [bHigh, aHigh];
      [aLow, bLow] = [bLow, aLow];
    }
    const result = Buffer.from(uuids);
    for (let i = 0; i < size; i += 1) {
      const at = i * BLOCK;
      const high = aHigh[i] ?? 0;
      const low = aLow[i] ?? 0;
      const middle = (low >>> 1) & 0xfffffff;
      const version = uuids.readUInt32BE(at + 4) & 0xf000;
      const variant = uuids.readUInt32BE(at + 8) & 0xc0000000;
      result.writeUInt32BE(((high << 3) | (low >>> 29)) >>> 0, at);
      result.writeUInt32BE((((middle >>> 12) << 16) | version | (middle & 0xfff)) >>> 0, at + 4);
      result.writeUInt32BE((variant | ((low & 1) << 29) | (bHigh[i] ?? 0)) >>> 0, at + 8);
      result.writeUInt32BE(bLow[i] ?? 0, at + 12);
    }
    return result;
  };
}

type Words = [number, number, number, number];
