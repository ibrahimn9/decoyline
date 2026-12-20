import { runJobs } from '@decoyline/db';

import type { SourceContext } from './source.ts';
import { makePlanOf } from './tasks/make-plan.ts';
import { readSource } from './tasks/read-source.ts';

/** Job payloads hold ids only. */
function idFrom(payload: unknown, name: string): string {
  const value = (payload as Record<string, unknown> | null)?.[name];
  if (typeof value !== 'string') throw new Error(`the job has no ${name}`);
  return value;
}

export function startWorker(context: SourceContext, options: { stopWithinMs?: number } = {}) {
  return runJobs({
    pool: context.pool,
    concurrency: 2,
    tasks: {
      read_source: (payload, { abortSignal }) =>
        readSource(context, idFrom(payload, 'source_id'), abortSignal),
      make_plan: (payload, { abortSignal }) =>
        makePlanOf(context, idFrom(payload, 'plan_id'), abortSignal),
    },
    log: (level, message) => {
      context.logger[level](message);
    },
    ...options,
  });
}
