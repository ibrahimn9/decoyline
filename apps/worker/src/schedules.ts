import { cronMatches, parseCron } from '@decoyline/contracts';
import type { Cron } from '@decoyline/contracts';
import { RequestError, requestRefresh, scheduledSources, startedBySchedule } from '@decoyline/db';
import type { Pool } from '@decoyline/db';
import type { Logger } from '@decoyline/runtime';

const MINUTE_MS = 60_000;

const minuteOf = (time: Date) => Math.floor(time.getTime() / MINUTE_MS) * MINUTE_MS;

/**
 * Starts the refreshes that schedules ask for (ADR-026): each minute since the last look, never
 * one from before the worker started, so a time it missed while down isn't caught up. A refresh
 * that runs already makes the schedule wait for its next time.
 */
export function scheduler({
  pool,
  logger,
  now,
}: {
  pool: Pool;
  logger: Logger;
  now: () => Date;
}): () => Promise<void> {
  let checked = minuteOf(now()) - MINUTE_MS;
  const unreadable = new Set<string>();
  return async () => {
    const latest = minuteOf(now());
    if (latest <= checked) return;
    const minutes: Date[] = [];
    for (let minute = checked + MINUTE_MS; minute <= latest; minute += MINUTE_MS) {
      minutes.push(new Date(minute));
    }
    for (const { id, schedule } of await scheduledSources(pool)) {
      let cron: Cron;
      try {
        cron = parseCron(schedule);
      } catch {
        // The API checks a schedule before it is saved; this one was written some other way.
        if (!unreadable.has(id)) logger.warn({ source_id: id }, 'a schedule can’t be read');
        unreadable.add(id);
        continue;
      }
      const due = minutes.find((minute) => cronMatches(cron, minute));
      if (due === undefined || (await startedBySchedule(pool, id, due))) continue;
      try {
        const refreshId = await requestRefresh(pool, { sourceId: id, personId: null });
        logger.info({ source_id: id, refresh_id: refreshId }, 'the schedule started a refresh');
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        logger.warn({ source_id: id, code: error.code }, 'the schedule could not start a refresh');
      }
    }
    checked = latest;
  };
}
