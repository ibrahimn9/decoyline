import { giveUpRefreshes, mastersInUse, retireMasters } from '@decoyline/db';
import { CopiesServer, masterOf } from '@decoyline/engine/copies';
import { removeMaster } from '@decoyline/engine/refresh';

import type { SourceContext } from './source.ts';

/** What jobs that use the copies server need. */
export interface CopiesContext extends SourceContext {
  copiesUrl: string;
  /** Of the copies server, as whoever installed it says. */
  diskBytes: number;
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
 * Compares the copies server with our records and deletes what has ended: masters of failed and
 * old refreshes, also those of a worker that died. What we have no record of is only reported:
 * it may belong to another Decoyline, or to a lost database of ours (HLD §6).
 */
export async function tidyUp(
  { pool, copiesUrl, logger }: Omit<CopiesContext, 'tidy'>,
  reported: Set<string>,
): Promise<void> {
  await giveUpRefreshes(pool, MOST_SILENCE_SECONDS);
  await retireMasters(pool, MASTERS_KEPT);
  const server = await CopiesServer.open(copiesUrl);
  try {
    // The server first: a master that is made meanwhile is in our records before it exists.
    const { databases, accounts } = await server.leftovers();
    const masters = new Set([
      ...databases.filter((name) => name.startsWith('dl_m_')),
      ...accounts.filter((name) => name.startsWith('dl_b_')).map(masterOf),
    ]);
    const known = await mastersInUse(pool, [...masters]);
    for (const master of masters) {
      const used = known.get(master);
      if (used === false) {
        await removeMaster(server, master);
        logger.info({ master }, 'deleted a master that nobody needs');
      } else if (used === undefined && !reported.has(master)) {
        reported.add(master);
        logger.warn({ master }, 'the copies server has a master we have no record of');
      }
    }
  } finally {
    await server.close();
  }
}
