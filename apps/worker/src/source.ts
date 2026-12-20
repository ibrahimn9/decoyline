import { keepFirstMaskKey } from '@decoyline/db';
import type { Pool, ReadingFailure, SourceRow } from '@decoyline/db';
import { LANGUAGES } from '@decoyline/engine/mask';
import type { MaskSettings } from '@decoyline/engine/mask';
import { SourceError, withSource } from '@decoyline/engine/structure';
import type { SourceSession } from '@decoyline/engine/structure';
import type { Logger } from '@decoyline/runtime';
import { createMaskKey, openMaskKey, openPassword, SecretError } from '@decoyline/runtime/secrets';
import type { SealKeys } from '@decoyline/runtime/secrets';

/** What every job that touches a source needs. */
export interface SourceContext {
  pool: Pool;
  keys: SealKeys;
  logger: Logger;
  now: () => Date;
}

/** An open snapshot holds back cleaning in production, so it ends in time (NFR-PRD-03). */
export class TooLongError extends Error {
  override readonly name = 'TooLongError';
}

const MINUTES = { usual: 60, most: 24 * 60 };
/** Each key takes 20 bytes or more (LLD 3 §4). */
const KEYS = { usual: 20_000_000, most: 500_000_000 };

const limit = (value: unknown, { usual, most }: { usual: number; most: number }): number =>
  typeof value === 'number' && value > 0 ? Math.min(value, most) : usual;

/** The limits of one source. A value that makes no sense counts as not set. */
export const limitsOf = ({ settings }: Pick<SourceRow, 'settings'>) => ({
  minutes: limit(settings.minutes, MINUTES),
  keys: Math.ceil(limit(settings.keys, KEYS)),
});

/** Language and country of the fakes. Without a country, no phone number can be dialled (BR-33). */
export function maskSettingsOf({ settings }: Pick<SourceRow, 'settings'>): MaskSettings {
  const { language, country } = settings;
  return {
    language: LANGUAGES.find((one) => one === language) ?? 'en',
    country: typeof country === 'string' && /^[A-Z]{2}$/.test(country) ? country : null,
  };
}

/** Opens the source's secrets and runs `work` in one read-only snapshot, for a limited time. */
export async function withOpenSource<T>(
  { pool, keys }: SourceContext,
  source: SourceRow,
  signal: AbortSignal | undefined,
  work: (session: SourceSession, maskKey: Buffer) => Promise<T>,
): Promise<T> {
  const password = await openPassword(keys, source.sealedPassword, source);
  const maskKey = await maskKeyOf(pool, keys, source);
  const { host, port, database, username, tlsMode, tlsAuthority } = source;
  const { minutes } = limitsOf(source);
  const tooLong = AbortSignal.timeout(minutes * 60_000);
  try {
    return await withSource(
      {
        host,
        port,
        database,
        user: username,
        password,
        tls: tlsMode,
        ...(tlsAuthority === null ? {} : { authority: tlsAuthority }),
      },
      (session) => work(session, maskKey),
      { signal: signal ? AbortSignal.any([signal, tooLong]) : tooLong },
    );
  } catch (error) {
    if (!tooLong.aborted || signal?.aborted) throw error;
    throw new TooLongError(`Stopped after ${minutes} minutes, to protect the source`, {
      cause: error,
    });
  }
}

async function maskKeyOf(pool: Pool, keys: SealKeys, source: SourceRow): Promise<Buffer> {
  const sealed =
    source.sealedMaskKey ??
    (await keepFirstMaskKey(pool, source.id, (await createMaskKey(keys, source.id)).sealed));
  return openMaskKey(keys, sealed, source.id);
}

/** Only messages we wrote ourselves are stored. */
export function describeFailure(error: unknown): ReadingFailure {
  if (error instanceof SourceError) {
    return { code: error.code, message: error.message, problems: error.problems };
  }
  if (error instanceof SecretError) {
    return { code: 'secret_refused', message: `${error.message}.`, problems: [] };
  }
  if (error instanceof TooLongError) {
    return { code: 'too_long', message: `${error.message}.`, problems: [] };
  }
  const message = 'Something went wrong in Decoyline. The worker’s log says more.';
  return { code: 'internal', message, problems: [] };
}
