import { replaceMaskKey } from '@decoyline/db';
import { createMaskKey } from '@decoyline/runtime/secrets';

import type { SourceContext } from '../source.ts';

/** Gives a source a new random key, so that every fake changes (FR-MSK-09). */
export async function changeMaskKey(
  { pool, keys, logger }: SourceContext,
  sourceId: string,
  version: number,
): Promise<void> {
  const log = logger.child({ source_id: sourceId });
  const { sealed } = await createMaskKey(keys, sourceId);
  if (await replaceMaskKey(pool, sourceId, { version, sealed }))
    log.info('changed the masking key');
  else log.info('the masking key was changed already, or the source was deleted');
}
