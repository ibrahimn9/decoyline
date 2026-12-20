import { failCopy, findCopyToMake, forgetVerifier, handOutCopy } from '@decoyline/db';
import type { CopyToMake } from '@decoyline/db';
import { CopiesServer } from '@decoyline/engine/copies';

import type { CopiesContext } from '../copies.ts';
import { describeFailure } from '../source.ts';

/**
 * Does what a copy waits for: its first database, a new one from the latest master, or another
 * password (LLD 5 §3). Run again after a crash, it starts from the beginning.
 */
export async function makeCopy(
  context: CopiesContext,
  copyId: string,
  stopping?: AbortSignal,
): Promise<void> {
  const { pool, copiesUrl } = context;
  const log = context.logger.child({ copy_id: copyId });
  const server = await CopiesServer.open(copiesUrl);
  // Whether the database the owner had before is gone already.
  let isReplaced = false;
  try {
    // A refresh can be withdrawn or retired while its master is cloned. Then the next one is used.
    for (;;) {
      const copy = await findCopyToMake(pool, copyId);
      if (!copy) {
        log.info('nothing is left to do for this copy');
        return;
      }
      if (!copy.clone) {
        await givePassword(context, server, copyId, copy);
        log.info('changed the password of a copy');
        return;
      }
      if (!copy.from) throw new NoMasterError('There is no checked refresh to copy any more.');
      const { refreshId, master, size } = copy.from;
      const release = await context.room.reserve(server, size);
      const started = performance.now();
      try {
        await server.cloneMaster(master, copy, copy.verifier);
      } catch (error) {
        if (await isStillLatest(context, copyId, refreshId)) throw error;
        continue;
      } finally {
        release();
      }
      const outcome = await handOutCopy(pool, copyId, refreshId, async () => {
        isReplaced = true;
        await server.placeCopy(copy);
        return { size: await server.sizeOf(copy.database) };
      });
      if (outcome === 'withdrawn') continue;
      if (outcome === 'ended') {
        await server.dropUnfinished(copy);
        log.info('the copy ended while it was made');
        return;
      }
      if (copy.verifier !== null) await forgetVerifier(pool, copyId, copy.verifier);
      log.info({ size, ms: Math.round(performance.now() - started) }, 'a copy is ready');
      return;
    }
  } catch (error) {
    if (stopping?.aborted) throw new Error('stopped before the copy was ready', { cause: error });
    const { code, message } =
      error instanceof NoMasterError
        ? { code: 'no_master', message: error.message }
        : describeFailure(error);
    if (code === 'internal') log.error({ err: error }, 'could not make the copy');
    else log.warn({ code }, 'could not make the copy');
    await failCopy(pool, copyId, { message, isLost: isReplaced });
  } finally {
    await server.close();
    await context.tidy();
  }
}

class NoMasterError extends Error {
  override readonly name = 'NoMasterError';
}

const isStillLatest = async (
  { pool }: CopiesContext,
  copyId: string,
  refreshId: string,
): Promise<boolean> => (await findCopyToMake(pool, copyId))?.from?.refreshId === refreshId;

async function givePassword(
  { pool }: CopiesContext,
  server: CopiesServer,
  copyId: string,
  { login, verifier }: CopyToMake,
): Promise<void> {
  if (verifier === null) return;
  await server.setPassword(login, verifier);
  await forgetVerifier(pool, copyId, verifier);
}
