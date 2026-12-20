import { findSource, keepFirstMaskKey, saveDiscovery, saveReadingFailure } from '@decoyline/db';
import type { Pool, ReadingFailure, SourceRow } from '@decoyline/db';
import { discover } from '@decoyline/engine/discover';
import { deriveKey } from '@decoyline/engine/mask';
import { SourceError, withSource } from '@decoyline/engine/structure';
import type { Logger } from '@decoyline/runtime';
import { createMaskKey, openMaskKey, openPassword, SecretError } from '@decoyline/runtime/secrets';
import type { SealKeys } from '@decoyline/runtime/secrets';

export interface ReadSourceContext {
  pool: Pool;
  keys: SealKeys;
  logger: Logger;
  now: () => Date;
}

/**
 * Connects to a source, reads its structure, samples its columns and stores what they seem to
 * hold (FR-SRC-01 to FR-SRC-05). What it stores and logs is names, counts and reasons.
 */
export async function readSource(
  { pool, keys, logger, now }: ReadSourceContext,
  sourceId: string,
  signal?: AbortSignal,
): Promise<void> {
  const log = logger.child({ source_id: sourceId });
  const source = await findSource(pool, sourceId);
  if (!source) {
    log.info('the source was deleted before it was read');
    return;
  }
  try {
    const password = await openPassword(keys, source.sealedPassword, source);
    const maskKey = await maskKeyOf(pool, keys, source);
    const { host, port, database, username, tlsMode, tlsAuthority } = source;
    const discovery = await withSource(
      {
        host,
        port,
        database,
        user: username,
        password,
        tls: tlsMode,
        ...(tlsAuthority === null ? {} : { authority: tlsAuthority }),
      },
      (session) =>
        discover(session, {
          fingerprintKey: deriveKey(maskKey, 'definition'),
          today: now().toISOString().slice(0, 10),
        }),
      signal,
    );
    const changes = await saveDiscovery(pool, sourceId, discovery);
    log.info({ tables: discovery.tables.length, ...changes }, 'read the source');
  } catch (error) {
    // Stopped on purpose: the job fails, and runs again when the worker is back.
    if (signal?.aborted) {
      throw new Error('stopped before the source was read', { cause: error });
    }
    const failure = describeFailure(error);
    if (failure.code === 'internal') log.error({ err: error }, 'could not read the source');
    else log.warn({ code: failure.code }, 'could not read the source');
    await saveReadingFailure(pool, sourceId, failure);
  }
}

async function maskKeyOf(pool: Pool, keys: SealKeys, source: SourceRow): Promise<Buffer> {
  const sealed =
    source.sealedMaskKey ??
    (await keepFirstMaskKey(pool, source.id, (await createMaskKey(keys, source.id)).sealed));
  return openMaskKey(keys, sealed, source.id);
}

/** Only messages we wrote ourselves are stored. */
function describeFailure(error: unknown): ReadingFailure {
  if (error instanceof SourceError) {
    return { code: error.code, message: error.message, problems: error.problems };
  }
  if (error instanceof SecretError) {
    return { code: 'secret_refused', message: `${error.message}.`, problems: [] };
  }
  const message = 'Something went wrong in Decoyline. The worker’s log says more.';
  return { code: 'internal', message, problems: [] };
}
