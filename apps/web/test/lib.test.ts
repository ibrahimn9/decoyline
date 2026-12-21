import { describe, expect, it } from 'vitest';

import { depth, places } from '../src/lib/pond.ts';
import { readSchedule, writeSchedule } from '../src/lib/schedule.ts';
import { positionOf, readShare, shareAt } from '../src/lib/share.ts';
import { branches } from '../src/lib/tree.ts';
import { age, ago, day, inTime, length } from '../src/lib/time.ts';
import { bytes, copyName, many, percent, stepName } from '../src/lib/words.ts';
import { safeBack } from '../src/lib/back.ts';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const before = (ms: number) => new Date(NOW - ms).toISOString();
const HOUR = 3_600_000;

describe('times', () => {
  it('rounds down, so that no copy is said to be fresher than it is', () => {
    expect(length(59 * 60_000)).toBe('59 minutes');
    expect(length(HOUR)).toBe('1 hour');
    expect(length(47.9 * HOUR)).toBe('1 day');
    expect(age(before(20_000), NOW)).toBe('Just now');
    expect(ago(before(3 * 24 * HOUR), NOW)).toBe('3 days ago');
    expect(inTime(before(-5 * HOUR), NOW)).toBe('in 5 hours');
    expect(inTime(before(10), NOW)).toBe('in a moment');
  });

  it('names yesterday, today and tomorrow by the calendar, not by 24 hours', () => {
    const at = (hours: number) => {
      const time = new Date(NOW);
      time.setHours(hours, 5, 0, 0);
      return time.toISOString();
    };
    const evening = Date.parse(at(23));
    expect(day(at(4), evening)).toBe('today at 04:05');
    expect(day(at(24 + 1), evening)).toBe('tomorrow at 01:05');
    expect(day(at(-1), Date.parse(at(1)))).toBe('yesterday at 23:05');
    expect(day('2025-03-09T12:00:00Z', NOW)).toMatch(/^9 Mar 2025 at \d\d:\d\d$/);
  });
});

describe('words', () => {
  it('counts', () => {
    expect(many(1, 'column')).toBe('1 column');
    expect(many(120_961, 'row')).toBe('120,961 rows');
    expect(many(2, 'copy', 'copies')).toBe('2 copies');
    expect([bytes(0), bytes(999), bytes(8_000_000), bytes(1_250_000_000)]).toEqual([
      '0 bytes',
      '999 bytes',
      '8 MB',
      '1.3 GB',
    ]);
    expect(percent(0.1)).toBe('0.1%');
    expect(stepName('a_new_step')).toBe('a_new_step');
  });

  it('names a copy after its owner, and never twice', () => {
    expect(copyName('Zoé Lind', new Set())).toBe('zoe_copy');
    expect(copyName('Zoé Lind', new Set(['zoe_copy', 'zoe_copy_2']))).toBe('zoe_copy_3');
    // Somebody else's copy has the first free name: the next one is tried.
    expect(copyName('Ada', new Set(), 1)).toBe('ada_copy_2');
    expect(copyName('***', new Set())).toBe('my_copy');
  });

  it('goes back only to a page of ours', () => {
    expect(safeBack('/columns?source=1')).toBe('/columns?source=1');
    for (const bad of [null, '', 'https://x.test', '//x.test', '/\\x.test', 'columns']) {
      expect(safeBack(bad)).toBe('/');
    }
  });
});

describe('the water', () => {
  const duck = (days: number) => ({ age: days, used: days / 7 });

  it('puts newer copies further right, and the oldest at the left end', () => {
    const at = places([duck(0), duck(2), duck(7)], 7, 12);
    expect(at).toEqual([91, 67, 7]);
  });

  it('keeps ducks of the same age apart, and all of them on the water', () => {
    const at = places(Array(8).fill(duck(7)) as ReturnType<typeof duck>[], 7, 12);
    expect(Math.max(...at)).toBeLessThanOrEqual(91);
    expect(Math.min(...at)).toBeGreaterThanOrEqual(7);
    for (const [i, place] of at.entries()) {
      if (i > 0) expect((at[i - 1] ?? 0) - place).toBeGreaterThanOrEqual(11.9);
    }
    const same = places([duck(0), duck(0), duck(0)], 7, 12);
    expect(same).toEqual([91, 79, 67]);
  });

  it('sinks a duck until its expiry, and no deeper', () => {
    expect(depth(duck(0))).toBe(4);
    expect(depth(duck(7))).toBe(66);
    expect(depth(duck(70))).toBe(66);
  });
});

describe('the share', () => {
  it('goes from 0.1 to 100, finer at the low end', () => {
    expect([shareAt(0), shareAt(1000)]).toEqual([0.1, 100]);
    expect(shareAt(435)).toBe(2);
    for (const share of [0.1, 0.5, 1, 2, 10, 50, 100]) {
      expect(shareAt(positionOf(share))).toBe(share);
    }
  });

  it('reads what a person types', () => {
    expect([readShare('2'), readShare(' 0,5 '), readShare('12.5 %')]).toEqual([2, 0.5, 12.5]);
    for (const bad of ['', '0', '101', 'all', '-3']) expect(readShare(bad)).toBeNull();
  });
});

describe('the schedule', () => {
  it.each([null, '0 4 * * *', '30 2 * * 1', '0 2 * * 1-5', '*/15 * * * *', '0 4 1 * *'])(
    'gives back %s as it was',
    (cron) => {
      expect(writeSchedule(readSchedule(cron))).toBe(cron);
    },
  );

  it('shows the simple ones simply', () => {
    expect(readSchedule('5 4 * * *')).toMatchObject({ kind: 'daily', time: '04:05' });
    expect(readSchedule('0 22 * * 7')).toMatchObject({ kind: 'weekly', weekday: 0 });
    expect(readSchedule('0 2 * * 1-5').kind).toBe('cron');
  });
});

describe('the tree of a slice', () => {
  const table = (name: string, reason: string) => ({
    ...{ schema: 'shop', name, reason, rows: 1, estimate: 1, through: [] },
  });
  const link = (child: string, parent: string, mode: 'follow' | 'required') => ({
    ...{ child: { schema: 'shop', name: child }, parent: { schema: 'shop', name: parent }, mode },
    ...{ child_columns: ['x'], parent_columns: ['id'], only_when: null, chosen: false },
    ...{ added: 1, filled: 1, emptied: 0 },
  });

  it('puts a table under the one it follows, whatever their order', () => {
    const result = {
      ...{ data_as_of: '2026-12-21T04:00:00Z', root: { schema: 'shop', name: 'customers' } },
      ...{ share: 2, rows: 5, bytes: 1, problems: [], warnings: [], left_out: [] },
      most_rows_through: null,
      tables: [
        table('countries', 'whole'),
        table('customers', 'root'),
        table('order_lines', 'follows'),
        table('orders', 'follows'),
        table('products', 'needed'),
      ],
      links: [
        link('order_lines', 'orders', 'follow'),
        link('order_lines', 'products', 'required'),
        link('orders', 'customers', 'follow'),
        link('orders', 'orders', 'follow'),
      ],
    };
    expect(branches(result).map(({ table: { name }, level }) => [name, level])).toEqual([
      ['customers', 0],
      ['orders', 1],
      ['order_lines', 2],
      ['products', 0],
      ['countries', 0],
    ]);
  });
});
