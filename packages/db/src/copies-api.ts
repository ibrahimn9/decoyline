import { sql } from '@decoyline/engine/sql';
import type pg from 'pg';

import { pageOf } from './pages.ts';
import type { Page, PageRequest } from './pages.ts';

export interface CopyRow {
  id: string;
  sourceId: string;
  name: string;
  state: 'requested' | 'ready' | 'closed' | 'failed' | 'expired' | 'deleted';
  shared: boolean;
  ownerId: string | null;
  tokenId: string | null;
  /** The person, or the token. */
  ownerName: string;
  refreshId: string | null;
  dataAsOf: Date | null;
  sizeBytes: number | null;
  /** Of the refresh it was made from: people change their copies afterwards. */
  rows: number | null;
  expiresAt: Date;
  createdAt: Date;
  why: string | null;
  resetRequested: boolean;
  database: string;
  user: string;
}

const COPY = sql`c.id, c.source_id AS "sourceId", c.name, c.state, c.shared,
  c.owner_id AS "ownerId", c.token_id AS "tokenId", c.refresh_id AS "refreshId",
  coalesce((SELECT p.name FROM people p WHERE p.id = c.owner_id),
           (SELECT a.name FROM api_tokens a WHERE a.id = c.token_id), '') AS "ownerName",
  (SELECT (k.report ->> 'rows')::double precision FROM checks k WHERE k.refresh_id = f.id) AS "rows",
  f.data_as_of AS "dataAsOf", c.size_bytes::double precision AS "sizeBytes",
  c.expires_at AS "expiresAt", c.created_at AS "createdAt", c.why,
  c.reset_requested_at IS NOT NULL AS "resetRequested", c.database_name AS database,
  c.login_name AS "user"`;

/** Whose copies a caller sees: everybody's, or their own and the shared ones. */
export interface CopyViewer {
  all: boolean;
  personId: string | null;
  tokenId: string | null;
}

/** The copies of a source that aren't deleted, the newest first (FR-CPY-08). */
export async function listCopies(
  pool: pg.Pool,
  sourceId: string,
  viewer: CopyViewer,
  page: PageRequest,
): Promise<Page<CopyRow>> {
  const { rows } = await pool.query<CopyRow>(
    sql`SELECT ${COPY} FROM copies c LEFT JOIN refreshes f ON f.id = c.refresh_id
        WHERE c.source_id = $1 AND c.state <> 'deleted'
          AND ($2 OR c.shared OR c.owner_id = $3 OR c.token_id = $4)
          AND ($5::uuid IS NULL OR c.id < $5)
        ORDER BY c.id DESC LIMIT $6`,
    [sourceId, viewer.all, viewer.personId, viewer.tokenId, page.after ?? null, page.limit + 1],
  );
  return pageOf(rows, page.limit);
}

export async function findCopy(pool: pg.Pool, copyId: string): Promise<CopyRow | undefined> {
  const { rows } = await pool.query<CopyRow>(
    sql`SELECT ${COPY} FROM copies c LEFT JOIN refreshes f ON f.id = c.refresh_id
        WHERE c.id = $1`,
    [copyId],
  );
  return rows[0];
}
