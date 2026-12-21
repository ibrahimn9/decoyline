import { z } from 'zod';

/**
 * A schedule of refreshes (ADR-026): five-field cron, in UTC. Minute, hour, day of the month,
 * month, day of the week (0 or 7 is Sunday). Numbers, `*`, ranges `a-b`, steps `/n` and lists
 * only: no names and no `@daily`, so that what is written is what runs. Pure: the time is given.
 */
export interface Cron {
  minutes: number[];
  hours: number[];
  days: number[];
  months: number[];
  weekdays: number[];
  /** Cron's rule: when both days are restricted, either one is enough. */
  anyDay: boolean;
}

const FIELDS = [
  { name: 'minute', low: 0, high: 59 },
  { name: 'hour', low: 0, high: 23 },
  { name: 'day', low: 1, high: 31 },
  { name: 'month', low: 1, high: 12 },
  { name: 'weekday', low: 0, high: 7 },
] as const;

export class CronError extends Error {
  override readonly name = 'CronError';
}

function readField(text: string, { name, low, high }: (typeof FIELDS)[number]): number[] {
  const found = new Set<number>();
  for (const part of text.split(',')) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new CronError(`The ${name} field can’t be read.`);
    const [, all, first, last, step] = match;
    const from = all === '*' ? low : Number(first);
    const to = all === '*' ? high : last !== undefined ? Number(last) : step ? high : from;
    const by = step === undefined ? 1 : Number(step);
    if (from < low || to > high || from > to || by < 1) {
      throw new CronError(`The ${name} field goes from ${low} to ${high}.`);
    }
    for (let value = from; value <= to; value += by) found.add(value);
  }
  return [...found].sort((a, b) => a - b);
}

export function parseCron(text: string): Cron {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new CronError('A schedule has five fields: minute, hour, day, month, weekday.');
  }
  const [minutes, hours, days, months, weekdays] = FIELDS.map((field, index) =>
    readField(parts[index] ?? '', field),
  ) as [number[], number[], number[], number[], number[]];
  return {
    minutes,
    hours,
    days,
    months,
    weekdays: [...new Set(weekdays.map((day) => day % 7))].sort((a, b) => a - b),
    anyDay: parts[2] !== '*' && parts[4] !== '*',
  };
}

function dayMatches(cron: Cron, time: Date): boolean {
  const day = cron.days.includes(time.getUTCDate());
  const weekday = cron.weekdays.includes(time.getUTCDay());
  return cron.anyDay ? day || weekday : day && weekday;
}

/** Whether the minute of this time is one of the schedule's. */
export function cronMatches(cron: Cron, time: Date): boolean {
  return (
    cron.minutes.includes(time.getUTCMinutes()) &&
    cron.hours.includes(time.getUTCHours()) &&
    cron.months.includes(time.getUTCMonth() + 1) &&
    dayMatches(cron, time)
  );
}

/** Long enough to reach every February 29th. */
const LOOK_AHEAD_MS = 8 * 366 * 86_400_000;

/** The first time strictly after `after`; undefined if there is none, such as February 30th. */
export function nextRun(cron: Cron, after: Date): Date | undefined {
  const time = new Date(after.getTime());
  time.setUTCSeconds(0, 0);
  time.setUTCMinutes(time.getUTCMinutes() + 1);
  const until = after.getTime() + LOOK_AHEAD_MS;
  while (time.getTime() <= until) {
    if (!cron.months.includes(time.getUTCMonth() + 1)) {
      time.setUTCMonth(time.getUTCMonth() + 1, 1);
      time.setUTCHours(0, 0);
    } else if (!dayMatches(cron, time)) {
      time.setUTCDate(time.getUTCDate() + 1);
      time.setUTCHours(0, 0);
    } else if (!cron.hours.includes(time.getUTCHours())) {
      time.setUTCHours(time.getUTCHours() + 1, 0);
    } else if (!cron.minutes.includes(time.getUTCMinutes())) {
      time.setUTCMinutes(time.getUTCMinutes() + 1);
    } else {
      return time;
    }
  }
  return undefined;
}

/** A schedule as the API takes it. */
export const scheduleSchema = z
  .string()
  .max(100)
  .superRefine((text, context) => {
    try {
      parseCron(text);
    } catch (error) {
      if (!(error instanceof CronError)) throw error;
      context.addIssue({ code: 'custom', message: error.message });
    }
  });
