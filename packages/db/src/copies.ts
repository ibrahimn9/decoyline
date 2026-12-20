import { randomBytes } from 'node:crypto';

import { passwordVerifier } from '@decoyline/engine/sql';
import pg from 'pg';

import type { Decider } from './decisions.ts';
import { RequestError } from './refreshes.ts';
import type { RequestErrorCode } from './refreshes.ts';
import { inTransaction } from './transaction.ts';

/** A person, or the token of a CI job. */
export type CopyOwner = { personId: string } | { tokenId: string };

export interface NewCopy {
  sourceId: string;
  owner: CopyOwner;
  name: string;
  shared?: boolean;
  /** Left out: the usual time of this source (BR-42). */
  expiresAt?: Date;
}

/** Shown once. Only its SCRAM hash is stored, until the account has it (ADR-011). */
export interface Credentials {
  id: string;
  database: string;
  user: string;
  password: string;
}

const REFUSALS: Record<string, [RequestErrorCode, string]> = {
  P0002: ['not_found', 'This doesn’t exist, or is no longer in use.'],
  DL001: ['no_checked_refresh', 'There is no checked refresh to copy yet.'],
  DL002: ['copy_limit_reached', 'You have as many copies as allowed. Delete one first.'],
  DL003: ['out_of_range', 'A copy can’t be kept for this long.'],
  '23505': ['name_in_use', 'Another copy has this name.'],
};

/** Runs one of our functions of migration 0009, and turns its refusals into ours. */
async function ask<T extends pg.QueryResultRow>(
  client: pg.ClientBase,
  text: string,
  values: unknown[],
): Promise<T[]> {
  try {
    return (await client.query<T>(text, values)).rows;
  } catch (error) {
    const refusal = error instanceof pg.DatabaseError ? REFUSALS[error.code ?? ''] : undefined;
    if (!refusal) throw error;
    throw new RequestError(...refusal);
  }
}

const HISTORY = `INSERT INTO history (source_id, person_id, token_id, action, subject, details)
  SELECT source_id, $2, $3, $4, name, jsonb_build_object('copy_id', id) FROM copies WHERE id = $1`;

const note = (client: pg.ClientBase, copyId: string, owner: CopyOwner, action: string) =>
  client.query(HISTORY, [
    copyId,
    'personId' in owner ? owner.personId : null,
    'tokenId' in owner ? owner.tokenId : null,
    action,
  ]);

/** 32 characters of ASCII, about 190 bits. */
const newPassword = () => randomBytes(24).toString('base64url');

/**
 * Asks for a copy of the latest checked master (FR-CPY-01). The password is in the answer and
 * nowhere else. Whether this person or token may is checked by the caller.
 */
export async function requestCopy(pool: pg.Pool, copy: NewCopy): Promise<Credentials> {
  const password = newPassword();
  const verifier = await passwordVerifier(password);
  const { sourceId, owner, name, shared = false, expiresAt = null } = copy;
  return inTransaction(pool, async (client) => {
    const [row] = await ask<{ id: string }>(
      client,
      'SELECT request_copy($1, $2, $3, $4, $5, $6, $7) AS id',
      [
        sourceId,
        'personId' in owner ? owner.personId : null,
        'tokenId' in owner ? owner.tokenId : null,
        name,
        shared,
        expiresAt,
        verifier,
      ],
    );
    const id = row?.id ?? '';
    await note(client, id, owner, 'copy.requested');
    return { id, password, ...(await namesOf(client, id)) };
  });
}

async function namesOf(client: pg.ClientBase, id: string) {
  const { rows } = await client.query<{ database: string; user: string }>(
    'SELECT database_name AS database, login_name AS "user" FROM copies WHERE id = $1',
    [id],
  );
  return { database: rows[0]?.database ?? '', user: rows[0]?.user ?? '' };
}

/** Replaces the password (FR-CPY-02). The old one works for a few seconds more. */
export async function renewCopyPassword(
  pool: pg.Pool,
  copyId: string,
  by: CopyOwner,
): Promise<Credentials> {
  const password = newPassword();
  const verifier = await passwordVerifier(password);
  return inTransaction(pool, async (client) => {
    await ask(client, 'SELECT request_copy_password($1, $2)', [copyId, verifier]);
    await note(client, copyId, by, 'copy.password_renewed');
    return { id: copyId, password, ...(await namesOf(client, copyId)) };
  });
}

/** Starts over from the latest master, with the same address and password (FR-CPY-04). */
export async function resetCopy(pool: pg.Pool, copyId: string, by: CopyOwner): Promise<void> {
  await inTransaction(pool, async (client) => {
    await ask(client, 'SELECT request_copy_reset($1)', [copyId]);
    await note(client, copyId, by, 'copy.reset_requested');
  });
}

export async function changeCopy(
  pool: pg.Pool,
  copyId: string,
  by: CopyOwner,
  { name, shared, expiresAt }: { name?: string; shared?: boolean; expiresAt?: Date },
): Promise<void> {
  await inTransaction(pool, async (client) => {
    const values = [copyId, name ?? null, shared ?? null, expiresAt ?? null];
    await ask(client, 'SELECT change_copy($1, $2, $3, $4)', values);
    await note(client, copyId, by, 'copy.changed');
  });
}

export async function deleteCopy(pool: pg.Pool, copyId: string, by: CopyOwner): Promise<void> {
  await inTransaction(pool, async (client) => {
    await ask(client, 'SELECT request_copy_delete($1)', [copyId]);
    await note(client, copyId, by, 'copy.delete_requested');
  });
}

/**
 * Takes back a refresh that was released with a leak in it (FR-CHK-08): no new copy comes from it,
 * and every copy of it closes within a minute. Answers how many.
 */
export async function withdrawRefresh(
  pool: pg.Pool,
  { sourceId, personId }: Decider,
  refreshId: string,
  reason: string,
): Promise<{ closed: number }> {
  if (reason.trim() === '') throw new RequestError('reason_required', 'Say why.');
  return inTransaction(pool, async (client) => {
    const { rows: found } = await client.query(
      'SELECT FROM refreshes WHERE id = $1 AND source_id = $2',
      [refreshId, sourceId],
    );
    if (found.length === 0) throw new RequestError('not_found', 'This refresh doesn’t exist.');
    const [row] = await ask<{ closed: number }>(
      client,
      'SELECT request_withdraw($1, $2) AS closed',
      [refreshId, reason.trim()],
    );
    const closed = row?.closed ?? 0;
    await client.query(
      `INSERT INTO history (source_id, person_id, action, subject, details)
       SELECT id, $2, 'refresh.withdrawn', name, $3 FROM sources WHERE id = $1`,
      [
        sourceId,
        personId,
        JSON.stringify({ refresh_id: refreshId, reason: reason.trim(), copies_closed: closed }),
      ],
    );
    return { closed };
  });
}

// What follows is the worker's side.

/** A copy that has work waiting, with the master it would come from. */
export interface CopyToMake {
  sourceId: string;
  database: string;
  login: string;
  verifier: string | null;
  /** Needs a new database: it has none yet, or a reset was asked for. */
  clone: boolean;
  /** The latest checked master; null if there is none. */
  from: { refreshId: string; master: string; size: number } | null;
}

/** Undefined if nothing is left to do for it. */
export async function findCopyToMake(
  pool: pg.Pool,
  copyId: string,
): Promise<CopyToMake | undefined> {
  const { rows } = await pool.query<CopyToMake>(
    `SELECT c.source_id AS "sourceId", c.database_name AS database, c.login_name AS login,
            c.password_verifier AS verifier,
            c.state = 'requested' OR c.reset_requested_at IS NOT NULL AS clone,
            (SELECT jsonb_build_object('refreshId', r.id, 'master', r.master_name,
                                       'size', coalesce(r.size_bytes, 0))
             FROM refreshes r WHERE r.source_id = c.source_id AND r.state = 'released'
             ORDER BY r.finished_at DESC, r.id DESC LIMIT 1) AS "from"
     FROM copies c WHERE c.id = $1 AND c.state IN ('requested', 'ready')
       AND (c.state = 'requested' OR c.reset_requested_at IS NOT NULL
            OR c.password_verifier IS NOT NULL)`,
    [copyId],
  );
  return rows[0];
}

/** The account has this hash now, so it goes. A newer one stays, with its own job. */
export async function forgetVerifier(
  pool: pg.Pool,
  copyId: string,
  verifier: string,
): Promise<void> {
  await pool.query(
    'UPDATE copies SET password_verifier = NULL WHERE id = $1 AND password_verifier = $2',
    [copyId, verifier],
  );
}

/**
 * Hands a finished clone out. `open` puts it in its place while nobody can withdraw its refresh or
 * end the copy: they wait, and find a copy they can close.
 */
export async function handOutCopy(
  pool: pg.Pool,
  copyId: string,
  refreshId: string,
  open: () => Promise<{ size: number }>,
): Promise<'ready' | 'withdrawn' | 'ended'> {
  return inTransaction(pool, async (client) => {
    const refresh = await client.query(
      "SELECT FROM refreshes WHERE id = $1 AND state IN ('released', 'retired') FOR SHARE",
      [refreshId],
    );
    if (refresh.rows.length === 0) return 'withdrawn';
    const copy = await client.query(
      `SELECT FROM copies WHERE id = $1 AND expires_at > now()
         AND (state = 'requested' OR (state = 'ready' AND reset_requested_at IS NOT NULL))
       FOR UPDATE`,
      [copyId],
    );
    if (copy.rows.length === 0) return 'ended';
    const { size } = await open();
    await client.query(
      `WITH changed AS (
         UPDATE copies c SET state = 'ready', refresh_id = $2, size_bytes = $3,
                             reset_requested_at = NULL, why = NULL
         WHERE c.id = $1 RETURNING c.id, c.source_id, c.name, old.state AS before
       )
       INSERT INTO history (source_id, action, subject, details)
       SELECT source_id, CASE before WHEN 'requested' THEN 'copy.ready' ELSE 'copy.reset' END,
              name, jsonb_build_object('copy_id', id, 'refresh_id', $2::uuid) FROM changed`,
      [copyId, refreshId, Math.round(size)],
    );
    return 'ready';
  });
}

/**
 * The clone could not be made. A copy that still has its old database keeps it; `isLost` says that
 * it has none any more. `message` is ours (BR-31).
 */
export async function failCopy(
  pool: pg.Pool,
  copyId: string,
  { message, isLost }: { message: string; isLost: boolean },
): Promise<void> {
  await pool.query(
    `WITH changed AS (
       UPDATE copies SET reset_requested_at = NULL, why = $2,
         state = CASE WHEN state = 'requested' OR $3::boolean THEN 'failed' ELSE state END,
         password_verifier =
           CASE WHEN state = 'requested' OR $3::boolean THEN NULL ELSE password_verifier END
       WHERE id = $1 AND (state = 'requested' OR (state = 'ready' AND reset_requested_at IS NOT NULL))
       RETURNING id, source_id, name
     )
     INSERT INTO history (source_id, action, subject, details)
     SELECT source_id, 'copy.failed', name, jsonb_build_object('copy_id', id, 'message', $2::text)
     FROM changed`,
    [copyId, message, isLost],
  );
}

/** What our tables say must end now: expired copies (FR-CPY-06), and those of disabled people. */
export async function endCopies(pool: pg.Pool): Promise<void> {
  await pool.query(
    `UPDATE copies c
     SET state = 'closed', expires_at = least(c.expires_at, now() + interval '7 days'),
         reset_requested_at = NULL, password_verifier = NULL, why = 'Its owner was disabled.'
     FROM people p
     WHERE p.id = c.owner_id AND p.disabled_at IS NOT NULL AND c.state IN ('requested', 'ready')`,
  );
  await pool.query(
    `UPDATE copies SET state = 'expired', password_verifier = NULL, reset_requested_at = NULL
     WHERE state IN ('requested', 'ready', 'closed') AND expires_at <= now()`,
  );
}

export type CopyFate = 'keep' | 'close' | 'delete';

/**
 * By the part of the name that a copy's databases and account share: what to do with them. One we
 * have no record of isn't in the answer.
 */
export async function copyFates(
  pool: pg.Pool,
  parts: readonly string[],
): Promise<Map<string, { fate: CopyFate; cloning: boolean }>> {
  const { rows } = await pool.query<{ part: string; fate: CopyFate; cloning: boolean }>(
    `SELECT substr(database_name, 6) AS part,
            CASE WHEN state = 'closed' THEN 'close' WHEN state IN ('requested', 'ready') THEN 'keep'
                 ELSE 'delete' END AS fate,
            state = 'requested' OR (state = 'ready' AND reset_requested_at IS NOT NULL) AS cloning
     FROM copies WHERE database_name = ANY (SELECT 'dl_c_' || p FROM unnest($1::text[]) AS p)`,
    [parts],
  );
  return new Map(rows.map(({ part, ...what }) => [part, what]));
}

/** Expired copies of which nothing is left on the copies server. */
export async function markDeleted(pool: pg.Pool, partsLeft: readonly string[]): Promise<number> {
  const { rowCount } = await pool.query(
    `WITH gone AS (
       UPDATE copies SET state = 'deleted', ended_at = now()
       WHERE state = 'expired' AND substr(database_name, 6) <> ALL ($1::text[])
       RETURNING id, source_id, name
     )
     INSERT INTO history (source_id, action, subject, details)
     SELECT source_id, 'copy.deleted', name, jsonb_build_object('copy_id', id) FROM gone`,
    [partsLeft],
  );
  return rowCount ?? 0;
}
