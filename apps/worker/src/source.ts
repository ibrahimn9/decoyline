import { keepFirstMaskKey } from '@decoyline/db';
import type { Pool, ReadingFailure, SourceRow, StoredRules } from '@decoyline/db';
import { LANGUAGES } from '@decoyline/engine/mask';
import type { MaskSettings } from '@decoyline/engine/mask';
import { messageOf } from '@decoyline/engine/refresh';
import { SourceError, withSource } from '@decoyline/engine/structure';
import type { SourceAddress, SourceSession } from '@decoyline/engine/structure';
import type { Logger } from '@decoyline/runtime';
import { createMaskKey, openMaskKey, openPassword, SecretError } from '@decoyline/runtime/secrets';
import type { SealKeys } from '@decoyline/runtime/secrets';

import { NoRoomError } from './room.ts';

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

const CONNECTIONS = { usual: 4, most: 16 };
const FINGERPRINTS = { usual: 50_000_000, most: 200_000_000 };

const limit = (value: unknown, { usual, most }: { usual: number; most: number }): number =>
  typeof value === 'number' && value > 0 ? Math.min(value, most) : usual;

/** The limits of one source. A value that makes no sense counts as not set. */
export const limitsOf = ({ settings }: Pick<SourceRow, 'settings'>) => ({
  minutes: limit(settings.minutes, MINUTES),
  keys: Math.ceil(limit(settings.keys, KEYS)),
  connections: Math.ceil(limit(settings.connections, CONNECTIONS)),
  fingerprints: Math.ceil(limit(settings.fingerprints, FINGERPRINTS)),
});

/** Language and country of the fakes. Without a country, no phone number can be dialled (BR-33). */
export function maskSettingsOf({
  language,
  country,
}: Pick<StoredRules, 'language' | 'country'>): MaskSettings {
  return {
    language: LANGUAGES.find((one) => one === language) ?? 'en',
    country: typeof country === 'string' && /^[A-Z]{2}$/.test(country) ? country : null,
  };
}

/** Opens the secrets of a source. They stay in this process. */
export async function openSource(
  { pool, keys }: SourceContext,
  source: SourceRow,
): Promise<{ address: SourceAddress; maskKey: Buffer }> {
  const password = await openPassword(keys, source.sealedPassword, source);
  const maskKey = await maskKeyOf(pool, keys, source);
  const { host, port, database, username, tlsMode, tlsAuthority } = source;
  return {
    address: {
      host,
      port,
      database,
      user: username,
      password,
      tls: tlsMode,
      ...(tlsAuthority === null ? {} : { authority: tlsAuthority }),
    },
    maskKey,
  };
}

/** Opens the source's secrets and runs `work` in one read-only snapshot, for a limited time. */
export async function withOpenSource<T>(
  context: SourceContext,
  source: SourceRow,
  signal: AbortSignal | undefined,
  work: (session: SourceSession, maskKey: Buffer) => Promise<T>,
): Promise<T> {
  const { address, maskKey } = await openSource(context, source);
  const { minutes } = limitsOf(source);
  const tooLong = AbortSignal.timeout(minutes * 60_000);
  try {
    return await withSource(address, (session) => work(session, maskKey), {
      signal: signal ? AbortSignal.any([signal, tooLong]) : tooLong,
    });
  } catch (error) {
    if (!tooLong.aborted || signal?.aborted) throw error;
    throw tooLongFor(minutes, error);
  }
}

export const tooLongFor = (minutes: number, cause: unknown) =>
  new TooLongError(`Stopped after ${minutes} minutes, to protect the source`, { cause });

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
  if (error instanceof NoRoomError)
    return { code: 'no_room', message: error.message, problems: [] };
  // PostgreSQL's own word for a full disk. The check before should have come first.
  if ((error as { code?: unknown } | null)?.code === '53100') {
    const message =
      'The disk of the copies server is full. Delete copies, or make the disk larger.';
    return { code: 'no_room', message, problems: [] };
  }
  const ours = messageOf(error);
  if (ours !== null) return { code: 'refresh_failed', message: ours, problems: [] };
  const message = 'Something went wrong in Decoyline. The worker’s log says more.';
  return { code: 'internal', message, problems: [] };
}
