import { MaskError } from './error.ts';
import type { Digest } from './keys.ts';

/** As our sessions make PostgreSQL print them: `1987-03-09 06:27:31.5+00 BC`. */
const DATE = /^(\d{4,})-(\d\d)-(\d\d)(.*?)( BC)?$/;

/** These name no day, so they stay. */
const NO_DAY = new Set(['infinity', '-infinity']);

const FARTHEST = 90;

/** From 90 days earlier to 90 days later, never 0 (BR-34). */
export function daysToMove(digest: Buffer): number {
  const step = digest.readUInt32BE(0) % (2 * FARTHEST);
  return step < FARTHEST ? step - FARTHEST : step - FARTHEST + 1;
}

/** Moves the day and keeps the time. */
export function moveDate(original: string, days: number): string {
  if (NO_DAY.has(original)) return original;
  const parts = DATE.exec(original);
  if (!parts) throw new MaskError('a date has an unknown form');
  const [, year = '', month = '', day = '', time = '', before] = parts;
  // Year 1 BC is year 0 for the calculation.
  const moved = dateOf(dayNumber(before ? 1 - Number(year) : Number(year), +month, +day) + days);
  const shown = moved.year > 0 ? moved.year : 1 - moved.year;
  const text = [String(shown).padStart(4, '0'), two(moved.month), two(moved.day)].join('-');
  return `${text}${time}${moved.year > 0 ? '' : ' BC'}`;
}

/** Moved by the date itself, so a date of birth gets the same fake wherever it is. */
export function birthFake(digest: Digest): (original: string) => string {
  return (original) => {
    const day = original.slice(0, 10) + (original.endsWith(' BC') ? ' BC' : '');
    return moveDate(original, daysToMove(digest(day, 0)));
  };
}

const two = (value: number) => String(value).padStart(2, '0');

// Days since 1970 in the Gregorian calendar, which PostgreSQL uses for all years. JavaScript's own
// Date stops at the year 275760. Years start in March here, so a leap day is the last day.
const ERA = 146_097;

function dayNumber(year: number, month: number, day: number): number {
  const y = month > 2 ? year : year - 1;
  const era = Math.floor(y / 400);
  const inEra = y - era * 400;
  const inYear = Math.floor((153 * ((month + 9) % 12) + 2) / 5) + day - 1;
  return era * ERA + inEra * 365 + Math.floor(inEra / 4) - Math.floor(inEra / 100) + inYear;
}

function dateOf(number: number): { year: number; month: number; day: number } {
  const era = Math.floor(number / ERA);
  const inEra = number - era * ERA;
  const year = Math.floor(
    (inEra - Math.floor(inEra / 1460) + Math.floor(inEra / 36_524) - Math.floor(inEra / 146_096)) /
      365,
  );
  const inYear = inEra - (365 * year + Math.floor(year / 4) - Math.floor(year / 100));
  const shifted = Math.floor((5 * inYear + 2) / 153);
  const month = shifted < 10 ? shifted + 3 : shifted - 9;
  return {
    year: year + era * 400 + (month <= 2 ? 1 : 0),
    month,
    day: inYear - Math.floor((153 * shifted + 2) / 5) + 1,
  };
}
