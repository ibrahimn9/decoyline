import { findSource, saveDiscovery, saveReadingFailure } from '@decoyline/db';
import { discover } from '@decoyline/engine/discover';
import { deriveKey } from '@decoyline/engine/mask';

import { describeFailure, maskSettingsOf, withOpenSource } from '../source.ts';
import type { SourceContext } from '../source.ts';

/**
 * Connects to a source, reads its structure, samples its columns and stores what they seem to
 * hold (FR-SRC-01 to FR-SRC-05). What it stores and logs is names, counts and reasons.
 */
export async function readSource(
  context: SourceContext,
  sourceId: string,
  signal?: AbortSignal,
): Promise<void> {
  const { pool, logger, now } = context;
  const log = logger.child({ source_id: sourceId });
  const source = await findSource(pool, sourceId);
  if (!source) {
    log.info('the source was deleted before it was read');
    return;
  }
  try {
    const discovery = await withOpenSource(context, source, signal, (session, maskKey) =>
      discover(session, {
        fingerprintKey: deriveKey(maskKey, 'definition'),
        today: now().toISOString().slice(0, 10),
        settings: maskSettingsOf({
          language: source.settings.language,
          country: source.settings.country,
        }),
      }),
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
