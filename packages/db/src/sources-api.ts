import { sql } from '@decoyline/engine/sql';
import pg from 'pg';

import type { Caller, SourceRole } from './people.ts';
import { RequestError } from './refreshes.ts';
import { WAITING } from './structure-api.ts';
import { inTransaction } from './transaction.ts';

export interface SourceAddressRow {
  host: string;
  port: number;
  database: string;
  username: string;
  tlsMode: 'verify-full' | 'verify-ca' | 'require' | 'disable';
  tlsAuthority: string | null;
}

export interface SourceView {
  id: string;
  name: string;
  serverVersion: number | null;
  checkedAt: Date | null;
  readError: {
    code: string;
    message: string;
    problems: { problem: string; fix: string | null }[];
  } | null;
  waiting: number;
  latestRefresh: {
    id: string;
    state: string;
    dataAsOf: string | null;
    finishedAt: string | null;
  } | null;
  createdAt: Date;
  address: SourceAddressRow;
  settings: Record<string, unknown>;
  schedule: string | null;
}

const VIEW = sql`s.id, s.name, s.server_version AS "serverVersion", s.checked_at AS "checkedAt",
  s.read_error AS "readError", s.created_at AS "createdAt", s.settings, s.schedule,
  jsonb_build_object('host', s.host, 'port', s.port, 'database', s.database,
                     'username', s.username, 'tlsMode', s.tls_mode,
                     'tlsAuthority', s.tls_authority) AS address,
  (SELECT count(*)::integer FROM column_rules r JOIN source_columns c ON c.id = r.column_id
     JOIN source_tables t ON t.id = c.table_id
   WHERE t.source_id = s.id AND t.gone_at IS NULL AND ${WAITING}) AS waiting,
  (SELECT jsonb_build_object('id', f.id, 'state', f.state, 'dataAsOf', f.data_as_of,
                             'finishedAt', f.finished_at)
   FROM refreshes f WHERE f.source_id = s.id ORDER BY f.id DESC LIMIT 1) AS "latestRefresh"`;

/** Sources this caller can see, with their role (LLD 6). */
export async function listSources(
  pool: pg.Pool,
  caller: Caller,
): Promise<(SourceView & { role: SourceRole | 'admin' })[]> {
  const { rows } = await pool.query<SourceView & { role: SourceRole | 'admin' }>(
    caller.kind === 'token'
      ? sql`SELECT ${VIEW}, $2::text AS role FROM sources s
            WHERE s.id = $1 AND s.removing_at IS NULL`
      : sql`SELECT ${VIEW}, CASE WHEN $2 THEN 'admin' ELSE r.role::text END AS role
            FROM sources s LEFT JOIN source_roles r ON r.source_id = s.id AND r.person_id = $1
            WHERE ($2 OR r.role IS NOT NULL) AND s.removing_at IS NULL ORDER BY s.name, s.id`,
    caller.kind === 'token' ? [caller.sourceId, caller.role] : [caller.personId, caller.isAdmin],
  );
  return rows;
}

export async function findSourceView(
  pool: pg.Pool,
  sourceId: string,
): Promise<SourceView | undefined> {
  const { rows } = await pool.query<SourceView>(
    sql`SELECT ${VIEW} FROM sources s WHERE s.id = $1 AND s.removing_at IS NULL`,
    [sourceId],
  );
  return rows[0];
}

const nameTaken = (error: unknown) =>
  error instanceof pg.DatabaseError && error.code === '23505'
    ? new RequestError('name_in_use', 'Another source has this name.')
    : error;

/**
 * Adds a source with its password sealed for the worker, and asks for a first reading (FR-SRC-01).
 * The worker refuses it there if the account can write (FR-SRC-02).
 */
export async function createSource(
  pool: pg.Pool,
  by: string,
  source: { name: string; address: SourceAddressRow; sealedPassword: Buffer; settings: object },
): Promise<string> {
  try {
    return await inTransaction(pool, async (client) => {
      const { address } = source;
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO sources (name, host, port, database, username, tls_mode, tls_authority,
                              sealed_password, settings)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [
          source.name,
          address.host,
          address.port,
          address.database,
          address.username,
          address.tlsMode,
          address.tlsAuthority,
          source.sealedPassword,
          source.settings,
        ],
      );
      const sourceId = rows[0]?.id ?? '';
      await client.query('SELECT request_source_read($1)', [sourceId]);
      await client.query(
        `INSERT INTO history (source_id, person_id, action, subject) VALUES ($1, $2, 'source.added', $3)`,
        [sourceId, by, source.name],
      );
      return sourceId;
    });
  } catch (error) {
    throw nameTaken(error);
  }
}

/**
 * Name, address and password, limits (FR-SRC-06). Decisions stay. A new address or password is
 * read again at once, so that an account that can write is found before the next refresh.
 */
export async function changeSource(
  pool: pg.Pool,
  by: string,
  sourceId: string,
  change: {
    name?: string | undefined;
    address?: SourceAddressRow | undefined;
    sealedPassword?: Buffer | undefined;
    settings?: object | undefined;
    /** Null: no schedule. */
    schedule?: string | null | undefined;
  },
): Promise<void> {
  try {
    await inTransaction(pool, async (client) => {
      const { address } = change;
      await client.query(
        `UPDATE sources SET name = coalesce($2, name),
           host = coalesce($3, host), port = coalesce($4, port), database = coalesce($5, database),
           username = coalesce($6, username), tls_mode = coalesce($7, tls_mode),
           tls_authority = CASE WHEN $8 THEN $9 ELSE tls_authority END,
           settings = coalesce($10, settings),
           schedule = CASE WHEN $11 THEN $12 ELSE schedule END
         WHERE id = $1`,
        [
          sourceId,
          change.name ?? null,
          address?.host ?? null,
          address?.port ?? null,
          address?.database ?? null,
          address?.username ?? null,
          address?.tlsMode ?? null,
          address !== undefined,
          address?.tlsAuthority ?? null,
          change.settings ?? null,
          change.schedule !== undefined,
          change.schedule ?? null,
        ],
      );
      // Apart: the api may write this column, never read it, not even to keep it as it is.
      if (change.sealedPassword !== undefined) {
        await client.query('UPDATE sources SET sealed_password = $2 WHERE id = $1', [
          sourceId,
          change.sealedPassword,
        ]);
      }
      const parts = [
        change.name !== undefined && 'name',
        address !== undefined && 'address',
        change.sealedPassword !== undefined && 'password',
        change.settings !== undefined && 'settings',
        change.schedule !== undefined && 'schedule',
      ].filter((part) => part !== false);
      await client.query(
        `INSERT INTO history (source_id, person_id, action, subject, details)
         SELECT id, $2, 'source.changed', name, jsonb_build_object('changed', $3::text[])
         FROM sources WHERE id = $1`,
        [sourceId, by, parts],
      );
      if (change.sealedPassword !== undefined) {
        await client.query('SELECT request_source_read($1)', [sourceId]);
      }
    });
  } catch (error) {
    throw nameTaken(error);
  }
}

/** Starts removing a source (FR-SRC-07). False if the name typed isn't its name. */
export async function requestSourceRemoval(
  pool: pg.Pool,
  by: string,
  sourceId: string,
  typedName: string,
): Promise<boolean> {
  return inTransaction(pool, async (client) => {
    const { rows } = await client.query(
      'SELECT FROM sources WHERE id = $1 AND name = $2 AND removing_at IS NULL FOR UPDATE',
      [sourceId, typedName],
    );
    if (rows.length === 0) return false;
    await client.query('SELECT request_source_removal($1, $2)', [sourceId, by]);
    return true;
  });
}

/** By person, as the api: asks for another reading of the structure (FR-SRC-05). */
export async function askToRead(pool: pg.Pool, sourceId: string, by: string): Promise<void> {
  await inTransaction(pool, async (client) => {
    await client.query('SELECT request_source_read($1)', [sourceId]);
    await client.query(
      `INSERT INTO history (source_id, person_id, action, subject)
       SELECT id, $2, 'source.read_requested', name FROM sources WHERE id = $1`,
      [sourceId, by],
    );
  });
}

export interface SourceProblems {
  readError: SourceView['readError'];
  notCopied: { kind: string; name: string; reason: string }[];
  tables: { id: string; table: string; problem: string }[];
  columns: { id: string; table: string; column: string; problem: string }[];
}

/** What can't be copied, and why (FR-SRC-04). Names and reasons, never a value. */
export async function sourceProblems(pool: pg.Pool, sourceId: string): Promise<SourceProblems> {
  const { rows } = await pool.query<SourceProblems>(
    `SELECT s.read_error AS "readError", s.not_copied AS "notCopied",
       coalesce((SELECT jsonb_agg(jsonb_build_object(
                   'id', t.id, 'table', t.schema_name || '.' || t.table_name, 'problem', t.problem)
                 ORDER BY t.schema_name, t.table_name)
                 FROM source_tables t
                 WHERE t.source_id = s.id AND t.problem IS NOT NULL AND t.gone_at IS NULL), '[]')
         AS tables,
       coalesce((SELECT jsonb_agg(jsonb_build_object(
                   'id', c.id, 'table', t.schema_name || '.' || t.table_name,
                   'column', c.column_name, 'problem', c.problem)
                 ORDER BY t.schema_name, t.table_name, c.column_name)
                 FROM source_columns c JOIN source_tables t ON t.id = c.table_id
                 WHERE t.source_id = s.id AND c.problem IS NOT NULL AND c.gone_at IS NULL
                   AND t.gone_at IS NULL), '[]') AS columns
     FROM sources s WHERE s.id = $1`,
    [sourceId],
  );
  const found = rows[0];
  if (!found) throw new RequestError('not_found', 'This source doesn’t exist.');
  return found;
}

export interface TokenRow {
  id: string;
  name: string;
  role: SourceRole;
  prefix: string;
  expiresAt: Date;
  revoked: boolean;
  createdBy: string;
  createdAt: Date;
}

const TOKEN = sql`id, name, role, prefix, expires_at AS "expiresAt", revoked_at IS NOT NULL AS revoked,
  created_by AS "createdBy", uuid_extract_timestamp(id) AS "createdAt"`;

export async function listTokens(pool: pg.Pool, sourceId: string): Promise<TokenRow[]> {
  const { rows } = await pool.query<TokenRow>(
    sql`SELECT ${TOKEN} FROM api_tokens WHERE source_id = $1 ORDER BY id`,
    [sourceId],
  );
  return rows;
}

/** A token for one source and one role, which expires (FR-API-02). Only its hash is kept. */
export async function createToken(
  pool: pg.Pool,
  by: string,
  sourceId: string,
  token: { name: string; role: SourceRole; days: number; prefix: string; hash: Buffer },
): Promise<TokenRow> {
  return inTransaction(pool, async (client) => {
    const { rows } = await client.query<TokenRow>(
      sql`INSERT INTO api_tokens (source_id, created_by, name, role, prefix, token_hash, expires_at)
          VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7))
          RETURNING ${TOKEN}`,
      [sourceId, by, token.name, token.role, token.prefix, token.hash, token.days],
    );
    const row = rows[0];
    if (!row) throw new Error('the token was not stored');
    await client.query(
      `INSERT INTO history (source_id, person_id, action, subject, details)
       VALUES ($1, $2, 'token.created', $3, jsonb_build_object('token_id', $4::uuid, 'role', $5::text))`,
      [sourceId, by, token.name, row.id, token.role],
    );
    return row;
  });
}

export async function revokeToken(pool: pg.Pool, by: string, tokenId: string): Promise<void> {
  await inTransaction(pool, async (client) => {
    const { rows } = await client.query<{ sourceId: string; name: string }>(
      `UPDATE api_tokens SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1
       RETURNING source_id AS "sourceId", name`,
      [tokenId],
    );
    const row = rows[0];
    if (!row) throw new RequestError('not_found', 'This token doesn’t exist.');
    await client.query(
      `INSERT INTO history (source_id, person_id, action, subject, details)
       VALUES ($1, $2, 'token.revoked', $3, jsonb_build_object('token_id', $4::uuid))`,
      [row.sourceId, by, row.name, tokenId],
    );
  });
}
