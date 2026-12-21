import { parseCron } from '@decoyline/contracts';

export const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

/** What the form shows for a schedule. Cron covers what the other three can't say. */
export interface Plan {
  kind: 'never' | 'daily' | 'weekly' | 'cron';
  /** `04:00`, in UTC. */
  time: string;
  weekday: number;
  cron: string;
}

const two = (n: number) => String(n).padStart(2, '0');

export function readSchedule(schedule: string | null): Plan {
  const usual: Plan = { kind: 'never', time: '02:00', weekday: 1, cron: schedule ?? '0 2 * * *' };
  if (schedule === null) return usual;
  const { minutes, hours, days, months, weekdays } = parseCron(schedule);
  const [minute] = minutes;
  const [hour] = hours;
  const [weekday] = weekdays;
  const isOnce = minutes.length === 1 && hours.length === 1;
  const everyDate = days.length === 31 && months.length === 12;
  if (!isOnce || !everyDate || minute === undefined || hour === undefined) {
    return { ...usual, kind: 'cron' };
  }
  const time = `${two(hour)}:${two(minute)}`;
  if (weekdays.length === 7) return { ...usual, kind: 'daily', time };
  if (weekdays.length === 1 && weekday !== undefined) {
    return { ...usual, kind: 'weekly', time, weekday };
  }
  return { ...usual, kind: 'cron' };
}

export function writeSchedule({ kind, time, weekday, cron }: Plan): string | null {
  const [hour, minute] = time.split(':').map(Number);
  const at = `${minute ?? 0} ${hour ?? 0}`;
  switch (kind) {
    case 'never':
      return null;
    case 'daily':
      return `${at} * * *`;
    case 'weekly':
      return `${at} * * ${weekday}`;
    case 'cron':
      return cron.trim();
  }
}
