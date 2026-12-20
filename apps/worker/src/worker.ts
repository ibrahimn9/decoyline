import { runJobs } from '@decoyline/db';

import { readSource } from './tasks/read-source.ts';
import type { ReadSourceContext } from './tasks/read-source.ts';

/** Job payloads hold ids only. */
function idFrom(payload: unknown, name: string): string {
  const value = (payload as Record<string, unknown> | null)?.[name];
  if (typeof value !== 'string') throw new Error(`the job has no ${name}`);
  return value;
}

export function startWorker(context: ReadSourceContext, options: { stopWithinMs?: number } = {}) {
  return runJobs({
    pool: context.pool,
    concurrency: 2,
    tasks: {
      read_source: (payload, { abortSignal }) =>
        readSource(context, idFrom(payload, 'source_id'), abortSignal),
    },
    log: (level, message) => {
      context.logger[level](message);
    },
    ...options,
  });
}
