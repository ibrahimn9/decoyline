import {
  copyFates,
  endCopies,
  forgetOldKeys,
  giveUpRefreshes,
  markDeleted,
  mastersInUse,
  retireMasters,
} from '@decoyline/db';
import type { CopyFate } from '@decoyline/db';
import { CopiesServer, partOf } from '@decoyline/engine/copies';
import { removeMaster } from '@decoyline/engine/refresh';

import type { WorkerMetrics } from './metrics.ts';
import type { Room } from './room.ts';
import type { SourceContext } from './source.ts';

/** What jobs that use the copies server need. */
export interface CopiesContext extends SourceContext {
  copiesUrl: string;
  room: Room;
  metrics: WorkerMetrics;
  /** Has PostgreSQL's own tools, by version. */
  toolsDirectory: string;
  /** Deletes what is no longer needed. Never fails: what stays is tried again. */
  tidy: () => Promise<void>;
}

/** BR-41. */
const MASTERS_KEPT = 2;
/** A refresh gives a sign of life every few seconds (LLD 5 §1). */
const MOST_SILENCE_SECONDS = 60;

/**
 * Compares the copies server with our records and ends what has ended: copies that expired, were
 * deleted or belong to a withdrawn refresh, and masters of failed and old refreshes, also those of
 * a worker that died. What we have no record of is only reported: it may belong to another
 * Decoyline, or to a lost database of ours (HLD §6).
 */
export async function tidyUp(
  { pool, copiesUrl, logger }: Pick<CopiesContext, 'pool' | 'copiesUrl' | 'logger'>,
  reported: Set<string>,
): Promise<void> {
  await giveUpRefreshes(pool, MOST_SILENCE_SECONDS);
  await retireMasters(pool, MASTERS_KEPT);
  await endCopies(pool);
  await forgetOldKeys(pool);
  const unknown = (name: string, what: string) => {
    if (reported.has(name)) return;
    reported.add(name);
    logger.warn({ name }, `the copies server has a ${what} we have no record of`);
  };
  // One that can't be ended must not save the others.
  const failures: unknown[] = [];
  const attempt = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      failures.push(error);
    }
  };

  const server = await CopiesServer.open(copiesUrl);
  try {
    // The server first: what is made meanwhile is in our records before it exists.
    const found = await server.leftovers();
    const isCopy = ({ name }: { name: string }) => /^dl_[cru]_/.test(name);
    const copies = Map.groupBy(found.filter(isCopy), ({ name }) => partOf(name));
    const fates = await copyFates(pool, [...copies.keys()]);
    const byUrgency = (wanted: CopyFate) =>
      [...copies].filter(([part]) => fates.get(part)?.fate === wanted);

    for (const [part, things] of byUrgency('close')) {
      if (things.some(({ open }) => open)) {
        await attempt(async () => {
          await server.closeCopy(namesOf(part));
          logger.warn({ name: namesOf(part).database }, 'closed a copy');
        });
      }
    }
    for (const [part] of byUrgency('delete')) {
      await attempt(async () => {
        await server.dropCopy(namesOf(part));
        copies.delete(part);
        logger.info({ name: namesOf(part).database }, 'deleted a copy');
      });
    }
    for (const [part, things] of byUrgency('keep')) {
      if (fates.get(part)?.cloning !== false) continue;
      if (things.some(({ name }) => name.startsWith('dl_r_'))) {
        await attempt(() => server.dropUnfinished(namesOf(part)));
      }
    }
    for (const part of copies.keys()) if (!fates.has(part)) unknown(`dl_c_${part}`, 'copy');
    await markDeleted(pool, [...copies.keys()]);

    const masters = new Set(
      found.filter((one) => !isCopy(one)).map(({ name }) => name.replace(/^dl_b_/, 'dl_m_')),
    );
    const known = await mastersInUse(pool, [...masters]);
    for (const master of masters) {
      const used = known.get(master);
      if (used === undefined) unknown(master, 'master');
      if (used !== false) continue;
      await attempt(async () => {
        await removeMaster(server, master);
        logger.info({ name: master }, 'deleted a master that nobody needs');
      });
    }
  } finally {
    await server.close();
  }
  if (failures.length > 0) throw failures[0];
}

const namesOf = (part: string) => ({ database: `dl_c_${part}`, login: `dl_u_${part}` });
