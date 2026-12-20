import { deleteSource, findSourceToRemove } from '@decoyline/db';
import { CopiesServer } from '@decoyline/engine/copies';
import { removeMaster } from '@decoyline/engine/refresh';

import type { CopiesContext } from '../copies.ts';

/** Its refresh still owns an unfinished master: the job is tried again shortly. */
export class StillRefreshingError extends Error {
  override readonly name = 'StillRefreshingError';
}

/**
 * Removes a source (FR-SRC-07, ADR-026): its copies and masters on the copies server first, then
 * the source with its secrets, rules and records. History stays. Run again, it goes on where it
 * stopped.
 */
export async function removeSource(context: CopiesContext, sourceId: string): Promise<void> {
  const log = context.logger.child({ source_id: sourceId });
  const found = await findSourceToRemove(context.pool, sourceId);
  if (!found) {
    log.info('the source is gone already');
    return;
  }
  if (found.running) {
    throw new StillRefreshingError('waiting for the refresh of this source to stop');
  }
  const server = await CopiesServer.open(context.copiesUrl);
  try {
    for (const copy of found.copies) await server.dropCopy(copy);
    for (const master of found.masters) await removeMaster(server, master);
  } finally {
    await server.close();
  }
  await deleteSource(context.pool, sourceId);
  log.info(
    { copies: found.copies.length, masters: found.masters.length },
    'removed a source with its copies and masters',
  );
}
