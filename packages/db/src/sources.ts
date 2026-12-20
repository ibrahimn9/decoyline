import pg from 'pg';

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
  /** Limits a person chose. What is missing has a default. */
  settings: Record<string, unknown>;
}

export async function findSource(pool: pg.Pool, sourceId: string): Promise<SourceRow | undefined> {
  const { rows } = await pool.query<SourceRow>(
    `SELECT id, host, port, database, username, tls_mode AS "tlsMode",
            tls_authority AS "tlsAuthority",
            sealed_password AS "sealedPassword", sealed_mask_key AS "sealedMaskKey", settings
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
