import { setTimeout as sleep } from 'node:timers/promises';

import { notFound } from './problem.ts';

const LOOK_EVERY_MS = 500;

/**
 * `?wait=`: reads until the work is done or the time is up, and gives what is there then
 * (LLD 6 §1). With no time to wait it reads once.
 */
export async function settled<T>(
  seconds: number | undefined,
  read: () => Promise<T | undefined>,
  isBusy: (found: T) => boolean,
): Promise<T> {
  const until = performance.now() + (seconds ?? 0) * 1000;
  for (;;) {
    const found = await read();
    if (found === undefined) throw notFound();
    if (!isBusy(found) || performance.now() >= until) return found;
    await sleep(LOOK_EVERY_MS);
  }
}
