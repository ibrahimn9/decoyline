const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;

/** How long, in one unit, rounded down: a copy is never said to be fresher than it is. */
export function length(ms: number): string {
  if (ms < HOUR) return count(Math.max(1, Math.floor(ms / MINUTE)), 'minute');
  if (ms < DAY) return count(Math.floor(ms / HOUR), 'hour');
  return count(Math.floor(ms / DAY), 'day');
}

export const age = (at: string, now: number): string => {
  const ms = now - Date.parse(at);
  return ms < MINUTE ? 'Just now' : length(ms);
};

export const ago = (at: string, now: number): string => {
  const ms = now - Date.parse(at);
  return ms < MINUTE ? 'just now' : `${length(ms)} ago`;
};

export const inTime = (at: string, now: number): string => {
  const ms = Date.parse(at) - now;
  return ms < MINUTE ? 'in a moment' : `in ${length(ms)}`;
};

// One language for the whole interface, and the reader's own time zone.
const TIME = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const DATE = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
const YEAR = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const EXACT = new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'long' });

export const exact = (at: string): string => EXACT.format(Date.parse(at));

const dayNumber = (time: Date) =>
  Date.UTC(time.getFullYear(), time.getMonth(), time.getDate()) / DAY;

/** The same words at the start of a line or a cell. */
export const first =
  (as: (at: string, now: number) => string) =>
  (at: string, now: number): string => {
    const words = as(at, now);
    return words.charAt(0).toUpperCase() + words.slice(1);
  };

/** `today at 04:00`, `yesterday at 18:20`, `21 Dec at 04:00`. */
export function day(at: string, now: number): string {
  const time = new Date(at);
  const today = new Date(now);
  const apart = dayNumber(time) - dayNumber(today);
  const word = { '-1': 'yesterday', '0': 'today', '1': 'tomorrow' }[String(apart)];
  const date = time.getFullYear() === today.getFullYear() ? DATE : YEAR;
  return `${word ?? date.format(time)} at ${TIME.format(time)}`;
}
