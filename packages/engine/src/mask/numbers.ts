import { MaskError } from './error.ts';
import type { Digest } from './keys.ts';
import type { ColumnType } from '../types.ts';

const DECIMAL = /^(-?)(\d+)(?:\.(\d*))?(e[+-]?\d+)?$/i;

/** Values that stand for no amount, so they stay: PostgreSQL's `NaN` and `Infinity`. */
const NO_AMOUNT = new Set(['NaN', 'Infinity', '-Infinity']);

/** How large a number can get in its column, as a whole number of its smallest unit. */
export function largestAmount({
  base,
  modifier,
}: Pick<ColumnType, 'base' | 'modifier'>): bigint | null {
  if (base === 'int2') return 32_767n;
  if (base === 'int4') return 2_147_483_647n;
  if (base === 'int8' || base === 'money') return 9_223_372_036_854_775_807n;
  if (base === 'numeric' && modifier >= 0) {
    return 10n ** BigInt(((modifier - 4) >> 16) & 0xffff) - 1n;
  }
  return null;
}

/**
 * Multiplies a number by 0.8 to 1.2 and keeps its sign and its decimals (LLD 4 §3). Zero stays
 * zero, like an empty text. Any other number changes, if only by one unit (BR-38).
 */
export function amountFake(
  digest: Digest,
  largest: bigint | null = null,
): (original: string) => string {
  return (original) => {
    if (NO_AMOUNT.has(original)) return original;
    // Money is printed as `-$1,234.50` (our sessions set lc_monetary to C).
    const parts = DECIMAL.exec(original.replace(/[$,]/g, ''));
    if (!parts) throw new MaskError('a number has an unknown form');
    const [, sign = '', whole = '', decimals = '', exponent = ''] = parts;
    const units = BigInt(whole + decimals);
    if (units === 0n) return original.replace(/[$,]/g, '');

    const clean = decimals.replace(/0+$/, '');
    const own = digest(`${sign}${whole}.${clean}${exponent.toLowerCase()}`, 0);
    const factor = 800_000n + BigInt(own.readUInt32BE(0) % 400_001);
    const scale = (by: bigint) => (units * by + 500_000n) / 1_000_000n;
    let fake = scale(factor);
    if (largest !== null && fake > largest) fake = scale(2_000_000n - factor);
    if (fake === units) fake = units === largest ? units - 1n : units + 1n;
    if (fake === 0n) fake = 1n;

    const digits = fake.toString().padStart(decimals.length + 1, '0');
    const at = digits.length - decimals.length;
    const point = decimals === '' ? '' : `.${digits.slice(at)}`;
    return `${sign}${digits.slice(0, at)}${point}${exponent}`;
  };
}
