import { describe, expect, it } from 'vitest';

import { cronMatches, nextRun, parseCron, scheduleSchema } from '../src/index.ts';

const at = (text: string) => new Date(`${text}Z`);
const next = (cron: string, after: string) => nextRun(parseCron(cron), at(after))?.toISOString();

describe('five-field cron in UTC (ADR-026)', () => {
  it('reads numbers, ranges, steps and lists', () => {
    expect(parseCron('0 2 * * *')).toMatchObject({ minutes: [0], hours: [2] });
    expect(parseCron('*/15 9-17/4 1,15 * 1-5')).toMatchObject({
      minutes: [0, 15, 30, 45],
      hours: [9, 13, 17],
      days: [1, 15],
      weekdays: [1, 2, 3, 4, 5],
    });
    // 7 is Sunday too.
    expect(parseCron('0 0 * * 7').weekdays).toEqual([0]);
    expect(parseCron('  30   4  *  *  0 ').minutes).toEqual([30]);
  });

  it('refuses what it does not understand', () => {
    for (const wrong of [
      '',
      '* * * *',
      '* * * * * *',
      '60 * * * *',
      '* 24 * * *',
      '* * 0 * *',
      '* * * 13 *',
      '* * * * 8',
      '5-1 * * * *',
      '*/0 * * * *',
      '1,,2 * * * *',
      'a * * * *',
      '0 0 * JAN MON',
      '@daily',
    ]) {
      expect(() => parseCron(wrong), wrong).toThrow();
      expect(scheduleSchema.safeParse(wrong).success, wrong).toBe(false);
    }
  });

  it('matches a minute', () => {
    const nightly = parseCron('0 2 * * *');
    expect(cronMatches(nightly, at('2026-12-21T02:00:00'))).toBe(true);
    expect(cronMatches(nightly, at('2026-12-21T02:00:59'))).toBe(true);
    expect(cronMatches(nightly, at('2026-12-21T02:01:00'))).toBe(false);
    expect(cronMatches(nightly, at('2026-12-21T03:00:00'))).toBe(false);
  });

  it('matches a day of the month or of the week when both are given, as cron does', () => {
    const either = parseCron('0 0 13 * 5');
    expect(cronMatches(either, at('2026-11-13T00:00:00'))).toBe(true); // a Friday the 13th
    expect(cronMatches(either, at('2026-12-13T00:00:00'))).toBe(true); // a Sunday the 13th
    expect(cronMatches(either, at('2026-12-18T00:00:00'))).toBe(true); // a Friday
    expect(cronMatches(either, at('2026-12-14T00:00:00'))).toBe(false);
    const fridays = parseCron('0 0 * * 5');
    expect(cronMatches(fridays, at('2026-12-13T00:00:00'))).toBe(false);
  });

  it('finds the next time, strictly after the given one', () => {
    expect(next('0 2 * * *', '2026-12-20T23:10:00')).toBe('2026-12-21T02:00:00.000Z');
    expect(next('0 2 * * *', '2026-12-21T02:00:00')).toBe('2026-12-22T02:00:00.000Z');
    expect(next('*/15 * * * *', '2026-12-21T10:07:30')).toBe('2026-12-21T10:15:00.000Z');
    expect(next('0 0 1 * *', '2026-12-21T00:00:00')).toBe('2027-01-01T00:00:00.000Z');
    expect(next('0 6 * * 1', '2026-12-20T12:00:00')).toBe('2026-12-21T06:00:00.000Z');
    expect(next('0 0 29 2 *', '2026-03-01T00:00:00')).toBe('2028-02-29T00:00:00.000Z');
    // February has no 30th: never.
    expect(next('0 0 30 2 *', '2026-03-01T00:00:00')).toBeUndefined();
  });
});
