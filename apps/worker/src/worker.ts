import { giveUpRefreshes, runJobs, takeWorkerSeat, unlockJobs } from '@decoyline/db';
import type { JobRunnerOptions } from '@decoyline/db';

import { tidyUp } from './copies.ts';
import { scheduler } from './schedules.ts';
import type { CopiesContext } from './copies.ts';
import { changeMaskKey } from './tasks/change-mask-key.ts';
import { makeCopy } from './tasks/make-copy.ts';
import { makePlanOf } from './tasks/make-plan.ts';
import { readSource } from './tasks/read-source.ts';
import { refresh } from './tasks/refresh.ts';
import { removeSource } from './tasks/remove-source.ts';

/** Job payloads hold ids and numbers only. */
const from = (payload: unknown, name: string): unknown =>
  (payload as Record<string, unknown> | null)?.[name];

function idFrom(payload: unknown, name: string): string {
  const value = from(payload, name);
  if (typeof value !== 'string') throw new Error(`the job has no ${name}`);
  return value;
}

function numberFrom(payload: unknown, name: string): number {
  const value = from(payload, name);
  if (typeof value !== 'number') throw new Error(`the job has no ${name}`);
  return value;
}

export interface WorkerOptions {
  /** How long jobs may finish after `stop()`, before they are aborted. */
  stopWithinMs?: number;
  tidyEveryMs?: number;
  /** How often to look at the schedules. Often, so that no minute is missed. */
  scheduleEveryMs?: number;
  /** Another worker may have taken over. Whoever runs this one must end it. */
  onLost: () => void;
}

export async function startWorker(
  base: Omit<CopiesContext, 'tidy'>,
  { tidyEveryMs = 60_000, scheduleEveryMs = 15_000, onLost, ...options }: WorkerOptions,
): Promise<{ stop: () => Promise<void> }> {
  const { pool, logger } = base;
  const leaveSeat = await takeWorkerSeat(pool, {
    onWait: () => {
      logger.warn('another worker is running: waiting for it to stop');
    },
    onLost,
  });
  // From here on, whatever another worker left in the middle has nobody.
  await unlockJobs(pool);
  const given = await giveUpRefreshes(pool, 0);
  if (given > 0) logger.warn({ refreshes: given }, 'ended the refreshes of a worker that died');

  const tidy = oneAtATime(tidier(base));
  await tidy();
  const context: CopiesContext = { ...base, tidy };
  const tidying = setInterval(() => void tidy(), tidyEveryMs);
  const schedule = oneAtATime(schedulesOf(base));
  const scheduling = setInterval(() => void schedule(), scheduleEveryMs);

  const run = (concurrency: number, tasks: JobRunnerOptions['tasks']) =>
    runJobs({
      pool,
      concurrency,
      tasks,
      log: (level, message) => {
        logger[level](message);
      },
      ...options,
    });
  // Each lane takes only its own kind of job, so that a long refresh never holds up the others.
  const lanes = await Promise.all([
    // One at a time: its keys and fingerprints can fill a gigabyte (tech spec §5).
    run(1, {
      refresh: (payload, { abortSignal }) =>
        refresh(context, idFrom(payload, 'refresh_id'), abortSignal),
    }),
    run(2, {
      read_source: (payload, { abortSignal }) =>
        readSource(context, idFrom(payload, 'source_id'), abortSignal),
      make_plan: (payload, { abortSignal }) =>
        makePlanOf(context, idFrom(payload, 'plan_id'), abortSignal),
      change_mask_key: (payload) =>
        changeMaskKey(context, idFrom(payload, 'source_id'), numberFrom(payload, 'version')),
      remove_source: (payload) => removeSource(context, idFrom(payload, 'source_id')),
    }),
    run(2, {
      make_copy: (payload, { abortSignal }) =>
        makeCopy(context, idFrom(payload, 'copy_id'), abortSignal),
    }),
    // Alone, so that closing a withdrawn copy never waits for anything else (FR-CHK-08).
    run(1, { tidy: () => tidy() }),
  ]);
  return {
    stop: async () => {
      clearInterval(tidying);
      clearInterval(scheduling);
      await Promise.all(lanes.map((lane) => lane.stop()));
      await tidy();
      await leaveSeat();
    },
  };
}

/** A schedule that fails now is looked at again at the next tick. */
function schedulesOf(context: Omit<CopiesContext, 'tidy'>): () => Promise<void> {
  const look = scheduler(context);
  return async () => {
    try {
      await look();
    } catch (error) {
      context.logger.warn({ err: error }, 'could not look at the schedules, trying again later');
    }
  };
}

/** Says in the log what it could not do, once for each master it doesn't know. */
function tidier(context: Omit<CopiesContext, 'tidy'>): () => Promise<void> {
  const reported = new Set<string>();
  return async () => {
    try {
      await tidyUp(context, reported);
    } catch (error) {
      context.logger.warn({ err: error }, 'could not tidy the copies server, trying again later');
    }
  };
}

/** Whoever calls while it runs waits for another run, which sees what changed meanwhile. */
function oneAtATime(work: () => Promise<void>): () => Promise<void> {
  let last = Promise.resolve();
  let next: Promise<void> | null = null;
  return () => {
    next ??= last.then(() => {
      next = null;
      last = work();
      return last;
    });
    return next;
  };
}
