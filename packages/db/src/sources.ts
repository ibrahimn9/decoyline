import pg from 'pg';

import type { Decider } from './decisions.ts';
import { inTransaction } from './transaction.ts';

/** What the worker needs to reach a source. The secrets are still sealed. */
export interface SourceRow {
  id: string;
  host: string;
  port: number;
  database: string;
  username: string;
  tlsMode: 'verify-full' | 'verify-ca' | 'require' | 'disable';
  tlsAuthority: string | null;
  sealedPassword: Buffer;
  sealedMaskKey: Buffer | null;
  /** Limits chosen for this source, over the defaults an admin chose. The rest is built in. */
  settings: Record<string, unknown>;
}

export async function findSource(pool: pg.Pool, sourceId: string): Promise<SourceRow | undefined> {
  const { rows } = await pool.query<SourceRow>(
    `SELECT id, host, port, database, username, tls_mode AS "tlsMode",
            tls_authority AS "tlsAuthority",
            sealed_password AS "sealedPassword", sealed_mask_key AS "sealedMaskKey",
            (SELECT d.limits FROM default_limits d) || settings AS settings
     FROM sources WHERE id = $1`,
    [sourceId],
  );
  return rows[0];
}

/** Stores the first masking key of a source. If another job was faster, gives that one back. */
export async function keepFirstMaskKey(
  pool: pg.Pool,
  sourceId: string,
  sealed: Buffer,
): Promise<Buffer> {
  const { rows } = await pool.query<{ key: Buffer }>(
    `UPDATE sources SET sealed_mask_key = coalesce(sealed_mask_key, $2) WHERE id = $1
     RETURNING sealed_mask_key AS key`,
    [sourceId, sealed],
  );
  const key = rows[0]?.key;
  if (!key) throw new Error('the source was deleted');
  return key;
}

/**
 * Asks the worker for a new masking key, as the api (FR-MSK-09). Every fake of the next refresh is
 * then a new one. Whether this person is an admin is checked by the caller.
 */
export async function requestMaskKey(
  pool: pg.Pool,
  { sourceId, personId }: Decider,
): Promise<void> {
  await inTransaction(pool, async (client) => {
    await client.query('SELECT request_mask_key($1)', [sourceId]);
    await client.query(
      `INSERT INTO history (source_id, person_id, action, subject)
       SELECT id, $2, 'source.mask_key_requested', name FROM sources WHERE id = $1`,
      [sourceId, personId],
    );
  });
}

/**
 * Replaces the masking key with this number, as the worker, and asks for another reading: the
 * fingerprints of definitions depend on the key. False if that key was replaced already.
 */
export async function replaceMaskKey(
  pool: pg.Pool,
  sourceId: string,
  { version, sealed }: { version: number; sealed: Buffer },
): Promise<boolean> {
  return inTransaction(pool, async (client) => {
    const { rowCount } = await client.query(
      `WITH changed AS (
         UPDATE sources SET sealed_mask_key = $3, mask_key_version = mask_key_version + 1
         WHERE id = $1 AND mask_key_version = $2 RETURNING id, name, mask_key_version AS version
       )
       INSERT INTO history (source_id, action, subject, details)
       SELECT id, 'source.mask_key_changed', name, jsonb_build_object('version', version)
       FROM changed`,
      [sourceId, version, sealed],
    );
    if (rowCount === 0) return false;
    await client.query('SELECT request_source_read($1)', [sourceId]);
    return true;
  });
}

/** Connections to our own database. Apps get them here, so that none needs a driver. */
export function connectPool(
  url: string,
  options: { max: number; onIdleError: (error: Error) => void },
): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max: options.max });
  // Without a listener, a lost idle connection would end the process.
  pool.on('error', options.onIdleError);
  // While a connection is in use, the query that fails reports it.
  pool.on('connect', (client) => client.on('error', () => undefined));
  return pool;
}

export type { Pool } from 'pg';

/** What is left of a source that is being removed, for the worker (FR-SRC-07). */
export interface SourceToRemove {
  name: string;
  /** Its refresh hasn't stopped yet: it still owns an unfinished master. */
  running: boolean;
  copies: { database: string; login: string }[];
  masters: string[];
}

export async function findSourceToRemove(
  pool: pg.Pool,
  sourceId: string,
): Promise<SourceToRemove | undefined> {
  return inTransaction(pool, async (client) => {
    const { rows } = await client.query<{ name: string; running: boolean }>(
      `SELECT name, EXISTS (SELECT FROM refreshes r WHERE r.source_id = s.id
                            AND r.state IN ('queued', 'reading', 'building', 'checking')) AS running
       FROM sources s WHERE id = $1 AND removing_at IS NOT NULL`,
      [sourceId],
    );
    const found = rows[0];
    if (!found) return undefined;
    // From now on nothing hands them out, and tidying deletes what it meets of them.
    await client.query(
      `UPDATE copies SET state = 'expired', password_verifier = NULL
       WHERE source_id = $1 AND state IN ('requested', 'ready', 'closed', 'failed')`,
      [sourceId],
    );
    const copies = await client.query<{ database: string; login: string }>(
      `SELECT database_name AS database, login_name AS login FROM copies
       WHERE source_id = $1 AND state <> 'deleted' ORDER BY id`,
      [sourceId],
    );
    const masters = await client.query<{ name: string }>(
      `SELECT master_name AS name FROM refreshes
       WHERE source_id = $1 AND master_name IS NOT NULL ORDER BY id`,
      [sourceId],
    );
    return {
      ...found,
      copies: copies.rows,
      masters: masters.rows.map(({ name }) => name),
    };
  });
}

/** The last step: the source, its secrets and rules, and all that depends on them. History stays. */
export async function deleteSource(pool: pg.Pool, sourceId: string): Promise<void> {
  await inTransaction(pool, async (client) => {
    const { rows } = await client.query<{ name: string }>(
      'DELETE FROM sources WHERE id = $1 AND removing_at IS NOT NULL RETURNING name',
      [sourceId],
    );
    if (!rows[0]) return;
    await client.query(
      `INSERT INTO history (source_id, action, subject) VALUES ($1, 'source.removed', $2)`,
      [sourceId, rows[0].name],
    );
  });
}
