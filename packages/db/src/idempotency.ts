import type pg from 'pg';

/** What to do with a request that carries an `Idempotency-Key` (LLD 6 §1). */
export type KeyClaim =
  | { kind: 'go' }
  | { kind: 'replay'; status: number; answer: unknown }
  /** The key was used for another method or path. */
  | { kind: 'other_request' }
  /** The first request with this key still runs. */
  | { kind: 'busy' };

/** A first request that stopped answering long ago crashed: the key is free again. */
const ABANDONED_AFTER = '2 minutes';

/** Claims the key for this request, or says what the first request with it answered. */
export async function claimKey(
  pool: pg.Pool,
  caller: string,
  key: string,
  route: string,
): Promise<KeyClaim> {
  const { rows: claimed } = await pool.query(
    `INSERT INTO idempotency_keys (caller, key, route) VALUES ($1, $2, $3)
     ON CONFLICT (caller, key) DO UPDATE SET created_at = now()
       WHERE idempotency_keys.status IS NULL AND idempotency_keys.route = excluded.route
         AND idempotency_keys.created_at < now() - $4::interval
     RETURNING 1`,
    [caller, key, route, ABANDONED_AFTER],
  );
  if (claimed.length > 0) return { kind: 'go' };
  const { rows } = await pool.query<{ route: string; status: number | null; answer: unknown }>(
    'SELECT route, status, answer FROM idempotency_keys WHERE caller = $1 AND key = $2',
    [caller, key],
  );
  const found = rows[0];
  // Forgotten meanwhile: claim it again.
  if (!found) return claimKey(pool, caller, key, route);
  if (found.route !== route) return { kind: 'other_request' };
  if (found.status === null) return { kind: 'busy' };
  return { kind: 'replay', status: found.status, answer: found.answer };
}

/** Keeps the answer for 24 hours. It must hold no secret: the caller takes them out. */
export async function keepAnswer(
  pool: pg.Pool,
  caller: string,
  key: string,
  status: number,
  answer: unknown,
): Promise<void> {
  await pool.query(
    'UPDATE idempotency_keys SET status = $3, answer = $4 WHERE caller = $1 AND key = $2',
    [caller, key, status, answer === undefined ? null : JSON.stringify(answer)],
  );
}

/** A request that failed may be tried again with the same key. */
export async function releaseKey(pool: pg.Pool, caller: string, key: string): Promise<void> {
  await pool.query(
    'DELETE FROM idempotency_keys WHERE caller = $1 AND key = $2 AND status IS NULL',
    [caller, key],
  );
}

/** Tidying: keys are kept for 24 hours. */
export async function forgetOldKeys(pool: pg.Pool): Promise<number> {
  const { rowCount } = await pool.query(
    "DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours'",
  );
  return rowCount ?? 0;
}
