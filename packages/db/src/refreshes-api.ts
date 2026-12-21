import type { LeakReport } from '@decoyline/engine/check';
import { sql } from '@decoyline/engine/sql';
import type pg from 'pg';

import { pageOf } from './pages.ts';
import type { Page, PageRequest } from './pages.ts';

export interface RefreshListed {
  id: string;
  sourceId: string;
  state: string;
  step: string | null;
  rulesVersion: number;
  dataAsOf: Date | null;
  sizeBytes: number | null;
  waitingColumns: number;
  startedBy: string | null;
  tokenId: string | null;
  /** The person or the token; null for the schedule. */
  starterName: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  errorStep: string | null;
  errorMessage: string | null;
  cancelRequested: boolean;
  withdrawnReason: string | null;
  checkPassed: boolean | null;
  /** Counted by the leak check. */
  rows: number | null;
}

export interface RefreshTableRow {
  table: string;
  rowsChosen: number;
  rowsRead: number;
  rowsLoaded: number;
  linksEmptied: number;
}

const LISTED = sql`f.id, f.source_id AS "sourceId", f.state, f.step,
  f.rules_version AS "rulesVersion", f.data_as_of AS "dataAsOf",
  f.size_bytes::double precision AS "sizeBytes", f.waiting_columns AS "waitingColumns",
  f.started_by AS "startedBy", f.token_id AS "tokenId", f.created_at AS "createdAt",
  coalesce((SELECT p.name FROM people p WHERE p.id = f.started_by),
           (SELECT a.name FROM api_tokens a WHERE a.id = f.token_id)) AS "starterName",
  (SELECT (k.report ->> 'rows')::double precision FROM checks k WHERE k.refresh_id = f.id) AS "rows",
  f.finished_at AS "finishedAt", f.error_step AS "errorStep", f.error_message AS "errorMessage",
  f.cancel_requested_at IS NOT NULL AS "cancelRequested", f.withdrawn_reason AS "withdrawnReason",
  (SELECT k.passed FROM checks k WHERE k.refresh_id = f.id) AS "checkPassed"`;

/** The refreshes of a source, the newest first (FR-REF-02). */
export async function listRefreshes(
  pool: pg.Pool,
  sourceId: string,
  page: PageRequest,
): Promise<Page<RefreshListed>> {
  const { rows } = await pool.query<RefreshListed>(
    sql`SELECT ${LISTED} FROM refreshes f
        WHERE f.source_id = $1 AND ($2::uuid IS NULL OR f.id < $2)
        ORDER BY f.id DESC LIMIT $3`,
    [sourceId, page.after ?? null, page.limit + 1],
  );
  return pageOf(rows, page.limit);
}

/** One refresh, with how far each table got (FR-REF-03). */
export async function findRefresh(
  pool: pg.Pool,
  refreshId: string,
): Promise<(RefreshListed & { tables: RefreshTableRow[] }) | undefined> {
  const { rows } = await pool.query<RefreshListed>(
    sql`SELECT ${LISTED} FROM refreshes f WHERE f.id = $1`,
    [refreshId],
  );
  const found = rows[0];
  if (!found) return undefined;
  const { rows: tables } = await pool.query<RefreshTableRow>(
    `SELECT table_label AS "table", rows_chosen::double precision AS "rowsChosen",
            rows_read::double precision AS "rowsRead", rows_loaded::double precision AS "rowsLoaded",
            links_emptied::double precision AS "linksEmptied"
     FROM refresh_tables WHERE refresh_id = $1 ORDER BY table_label`,
    [refreshId],
  );
  return { ...found, tables };
}

export interface CheckRow {
  passed: boolean;
  report: LeakReport;
  createdAt: Date;
}

/** The leak check of a refresh, if it ran (FR-CHK-05). */
export async function findCheck(pool: pg.Pool, refreshId: string): Promise<CheckRow | undefined> {
  const { rows } = await pool.query<CheckRow>(
    'SELECT passed, report, created_at AS "createdAt" FROM checks WHERE refresh_id = $1',
    [refreshId],
  );
  return rows[0];
}

export interface ScheduledSource {
  id: string;
  schedule: string;
}

/** Sources with a schedule, unless they are being removed (ADR-026). */
export async function scheduledSources(pool: pg.Pool): Promise<ScheduledSource[]> {
  const { rows } = await pool.query<ScheduledSource>(
    `SELECT id, schedule FROM sources
     WHERE schedule IS NOT NULL AND removing_at IS NULL ORDER BY id`,
  );
  return rows;
}

/** Whether the schedule started a refresh of this source at this minute or later. */
export async function startedBySchedule(
  pool: pg.Pool,
  sourceId: string,
  since: Date,
): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT FROM refreshes WHERE source_id = $1 AND started_by IS NULL AND token_id IS NULL
       AND created_at >= $2 LIMIT 1`,
    [sourceId, since],
  );
  return rows.length > 0;
}
