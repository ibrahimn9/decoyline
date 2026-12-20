import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { birthFake, daysToMove, moveDate } from '../src/mask/dates.ts';
import { digestWith } from '../src/mask/keys.ts';
import { joinArray, joinRange, splitArray, splitRange } from '../src/mask/literals.ts';
import { amountFake, largestAmount } from '../src/mask/numbers.ts';

const digest = digestWith(Buffer.alloc(32, 5));

describe('amounts (LLD 4 §3)', () => {
  const fake = amountFake(digest);

  it('stays within 20%, with the same sign and decimals, and always changes', async () => {
    await fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10n ** 20n }),
        fc.nat({ max: 6 }),
        fc.boolean(),
        (units, scale, negative) => {
          const digits = units.toString().padStart(scale + 1, '0');
          const at = digits.length - scale;
          const text = `${negative ? '-' : ''}${digits.slice(0, at)}${scale > 0 ? '.' : ''}${digits.slice(at)}`;
          const result = fake(text);
          expect(result.startsWith('-')).toBe(negative);
          expect(result.split('.')[1]?.length ?? 0).toBe(scale);
          const back = BigInt(result.replace(/[-.]/g, ''));
          expect(back).not.toBe(units);
          expect(back > 0n).toBe(true);
          const difference = back > units ? back - units : units - back;
          expect(difference * 5n <= units + 5n).toBe(true);
        },
      ),
    );
  });

  it('keeps what is no amount, and reads every form PostgreSQL prints', () => {
    expect(['0', '0.00', '$0.00', 'NaN', '-Infinity'].map(fake)).toEqual([
      '0',
      '0.00',
      '0.00',
      'NaN',
      '-Infinity',
    ]);
    expect(fake('-$1,234.50')).toMatch(/^-\d{3,4}\.\d\d$/);
    expect(fake('1.5e+300')).toMatch(/^\d\.\de\+300$/);
    expect(Number(fake('1000.0000'))).toBeCloseTo(Number(fake('1000')), -1);
    expect(() => fake('12 ducks')).toThrow(/^a number has an unknown form$/);
  });

  it('never grows out of its column', () => {
    const numeric = { base: 'numeric', modifier: ((4 << 16) | 2) + 4 };
    expect(largestAmount(numeric)).toBe(9_999n);
    const small = amountFake(digest, largestAmount({ base: 'int2', modifier: -1 }));
    for (let i = 0; i < 2_000; i += 1) {
      expect(Math.abs(Number(small(String(32_767 - i))))).toBeLessThanOrEqual(32_767);
      const exact = amountFake(digest, 9_999n)((99.99 - i / 100).toFixed(2));
      expect(Number(exact)).toBeLessThanOrEqual(99.99);
    }
    expect(amountFake(digest, 9n)('9')).not.toBe('9');
    expect(largestAmount({ base: 'numeric', modifier: -1 })).toBeNull();
  });
});

describe('dates (BR-34)', () => {
  it('moves by 1 to 90 days in either direction', () => {
    const moves = Array.from({ length: 5_000 }, (_, i) => daysToMove(digest(String(i), 0)));
    expect(Math.min(...moves)).toBe(-90);
    expect(Math.max(...moves)).toBe(90);
    expect(moves).not.toContain(0);
    expect(new Set(moves).size).toBe(180);
  });

  it('counts days like JavaScript does, where JavaScript can', async () => {
    const day = 86_400_000;
    const days = fc.integer({ min: -700_000, max: 2_900_000 });
    await fc.assert(
      fc.property(days, fc.integer({ min: -90, max: 90 }), (start, move) => {
        const iso = (number: number) => new Date(number * day).toISOString().slice(0, 10);
        expect(moveDate(iso(start), move)).toBe(iso(start + move));
      }),
      { numRuns: 2_000 },
    );
  });

  it('keeps the time, and reads old, far and endless dates', () => {
    expect(moveDate('1973-09-23 06:27:31.645918+00', 10)).toBe('1973-10-03 06:27:31.645918+00');
    expect(moveDate('2024-02-28', 1)).toBe('2024-02-29');
    expect(moveDate('0001-01-01', -1)).toBe('0001-12-31 BC');
    expect(moveDate('0001-12-31 23:00:00 BC', 1)).toBe('0001-01-01 23:00:00');
    expect(moveDate('0044-03-15 BC', 30)).toBe('0044-04-14 BC');
    expect(moveDate('294276-12-01', 31)).toBe('294277-01-01');
    expect(moveDate('-infinity', 5)).toBe('-infinity');
    expect(() => moveDate('yesterday', 1)).toThrow(/^a date has an unknown form$/);
  });

  it('gives a birthday the same fake as a date and as a time', () => {
    const fake = birthFake(digest);
    expect(fake('1987-03-09 10:00:00')).toBe(`${fake('1987-03-09')} 10:00:00`);
    expect(fake('1987-03-09')).not.toBe('1987-03-09');
  });
});

describe('arrays and ranges (LLD 4 §5)', () => {
  it('takes arrays apart', () => {
    expect(splitArray('{}')).toEqual({ around: ['{}'], items: [] });
    expect(splitArray('{a,"b \\"c\\\\,}",NULL,"NULL",""}').items).toEqual([
      'a',
      'b "c\\,}',
      null,
      'NULL',
      '',
    ]);
    expect(splitArray('[0:1][1:2]={{1,2},{3,NULL}}')).toEqual({
      around: ['[0:1][1:2]={{', ',', '},{', ',', '}}'],
      items: ['1', '2', '3', null],
    });
    for (const wrong of ['', 'a', '{"a}', '{{a}', '{"a\\']) {
      expect(() => splitArray(wrong)).toThrow(/^a list has an unknown form$/);
    }
  });

  it('writes any items back so that they are read the same', async () => {
    await fc.assert(
      fc.property(fc.array(fc.option(fc.string({ unit: 'binary' })), { minLength: 1 }), (items) => {
        const around = items.map((_, i) => (i === 0 ? '{' : ','));
        const parts = { around: [...around, '}'], items };
        expect(splitArray(joinArray(parts))).toEqual(parts);
      }),
    );
  });

  it('takes ranges of dates apart', () => {
    const move = (text: string) => {
      const { around, items } = splitRange(text);
      return joinRange({ around, items: items.map((item) => moveDate(item ?? '', 1)) });
    };
    expect(move('[2024-01-31,2024-02-29)')).toBe('["2024-02-01","2024-03-01")');
    expect(move('["2024-01-01 10:00:00+00",)')).toBe('["2024-01-02 10:00:00+00",)');
    expect(move('(,infinity]')).toBe('(,"infinity"]');
    expect(move('empty')).toBe('empty');
    expect(move('{}')).toBe('{}');
    expect(move('{[2024-01-01,2024-01-02),[2024-02-01,)}')).toBe(
      '{["2024-01-02","2024-01-03"),["2024-02-02",)}',
    );
  });
});
