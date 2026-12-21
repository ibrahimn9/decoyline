import type { LeakReport } from '@decoyline/engine/check';
import type { RefreshStep } from '@decoyline/engine/refresh';
import { sql } from '@decoyline/engine/sql';
import pg from 'pg';

import type { Decider } from './decisions.ts';
import { WAITING } from './structure-api.ts';
import { inTransaction } from './transaction.ts';

export type RequestErrorCode =
  | 'not_found'
  | 'no_slice'
  | 'refresh_running'
  | 'not_running'
  | 'reason_required'
  | 'no_checked_refresh'
  | 'copy_limit_reached'
  | 'out_of_range'
  | 'name_in_use';

/** A request that can't be done now. Nothing was saved. */
export class RequestError extends Error {
  override readonly name = 'RequestError';
  readonly code: RequestErrorCode;

  constructor(code: RequestErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** The states in which a refresh has work to do. */
const RUNNING = sql`('queued', 'reading', 'building', 'checking')`;

const HISTORY = `INSERT INTO history (source_id, person_id, action, subject, details)
  SELECT id, $2, $3, name, $4 FROM sources WHERE id = $1`;

/**
 * Freezes the rules and asks the worker for a refresh (FR-REF-01). Without a person or a token, it
 * is the schedule's. Whether this caller may is checked by the caller.
 */
export async function requestRefresh(
  pool: pg.Pool,
  {
    sourceId,
    personId,
    tokenId = null,
  }: { sourceId: string; personId: string | null; tokenId?: string | null },
): Promise<string> {
  return inTransaction(pool, async (client) => {
    let id: string;
    try {
      const { rows } = await client.query<{ id: string }>(
        'SELECT request_refresh($1, $2, $3) AS id',
        [sourceId, personId, tokenId],
      );
      id = rows[0]?.id ?? '';
    } catch (error) {
      if (!(error instanceof pg.DatabaseError)) throw error;
      if (error.code === 'P0002') {
        throw new RequestError('no_slice', 'Choose which rows to copy first.');
      }
      if (error.constraint === 'one_running_refresh') {
        throw new RequestError('refresh_running', 'A refresh of this source is running already.');
      }
      throw error;
    }
    await client.query(
      `INSERT INTO history (source_id, person_id, token_id, action, subject, details)
       SELECT id, $2, $3, 'refresh.requested', name, $4 FROM sources WHERE id = $1`,
      [sourceId, personId, tokenId, JSON.stringify({ refresh_id: id })],
    );
    return id;
  });
}

/** Stops a refresh that waits or runs (FR-REF-04). */
export async function cancelRefresh(
  pool: pg.Pool,
  { sourceId, personId }: Decider,
  refreshId: string,
): Promise<void> {
  await inTransaction(pool, async (client) => {
    const { rows } = await client.query('SELECT FROM refreshes WHERE id = $1 AND source_id = $2', [
      refreshId,
      sourceId,
    ]);
    if (rows.length === 0) throw new RequestError('not_found', 'This refresh doesn’t exist.');
    try {
      await client.query('SELECT request_refresh_cancel($1)', [refreshId]);
    } catch (error) {
      if (!(error instanceof pg.DatabaseError) || error.code !== 'P0002') throw error;
      throw new RequestError('not_running', 'This refresh has ended already.');
    }
    const details = JSON.stringify({ refresh_id: refreshId });
    await client.query(HISTORY, [sourceId, personId, 'refresh.cancel_requested', details]);
  });
}

export interface RefreshRow {
  sourceId: string;
  rulesVersion: number;
}

/**
 * Takes a refresh that waits. Undefined if it was cancelled, deleted or started before: a refresh
 * never continues, because its snapshot is gone. The name of its master is stored before the
 * master exists, so that one can never be left behind unknown.
 */
export async function startRefresh(
  pool: pg.Pool,
  refreshId: string,
  masterName: string,
): Promise<RefreshRow | undefined> {
  const { rows } = await pool.query<RefreshRow>(
    `UPDATE refreshes
     SET state = 'reading', step = 'connect', master_name = $2, heartbeat_at = now()
     WHERE id = $1 AND state = 'queued'
     RETURNING source_id AS "sourceId", rules_version AS "rulesVersion"`,
    [refreshId, masterName],
  );
  return rows[0];
}

const STATES: Record<RefreshStep, 'reading' | 'building' | 'checking'> = {
  connect: 'reading',
  choose: 'reading',
  structure: 'reading',
  create: 'reading',
  load: 'reading',
  build: 'building',
  check: 'checking',
  release: 'checking',
};

const given = (changed: number | null): void => {
  if (changed === 0) throw new Error('this refresh was ended by someone else');
};

export async function recordStep(
  pool: pg.Pool,
  refreshId: string,
  step: RefreshStep,
): Promise<void> {
  const { rowCount } = await pool.query(
    sql`UPDATE refreshes SET step = $2, state = $3, heartbeat_at = now()
     WHERE id = $1 AND state IN ${RUNNING}`,
    [refreshId, step, STATES[step]],
  );
  given(rowCount);
}

/**
 * After the structure was read again: how many columns wait for a decision, and so are left out
 * of this refresh (FR-COL-03). When it was asked for, nobody knew about the new ones.
 */
export async function recordWaiting(pool: pg.Pool, refreshId: string): Promise<void> {
  await pool.query(
    sql`UPDATE refreshes f SET waiting_columns = (
          SELECT count(*)::integer FROM column_rules r
          JOIN source_columns c ON c.id = r.column_id
          JOIN source_tables t ON t.id = c.table_id
          WHERE t.source_id = f.source_id AND t.gone_at IS NULL AND ${WAITING})
        WHERE f.id = $1`,
    [refreshId],
  );
}

/** What will be copied, so that progress has an end. */
export async function recordPlan(
  pool: pg.Pool,
  refreshId: string,
  { dataAsOf, tables }: { dataAsOf: string; tables: readonly { label: string; rows: number }[] },
): Promise<void> {
  await inTransaction(pool, async (client) => {
    await client.query('UPDATE refreshes SET data_as_of = $2 WHERE id = $1', [refreshId, dataAsOf]);
    await client.query(
      `INSERT INTO refresh_tables (refresh_id, table_label, rows_chosen)
       SELECT $1, label, chosen FROM unnest($2::text[], $3::bigint[]) AS t (label, chosen)
       ON CONFLICT (refresh_id, table_label) DO UPDATE SET rows_chosen = excluded.rows_chosen`,
      [refreshId, tables.map(({ label }) => label), tables.map(({ rows }) => rows)],
    );
  });
}

/** A sign of life, with the rows read so far. Answers whether somebody asked to cancel. */
export async function recordBeat(
  pool: pg.Pool,
  refreshId: string,
  progress: ReadonlyMap<string, number>,
): Promise<{ cancel: boolean }> {
  if (progress.size > 0) {
    await pool.query(
      `UPDATE refresh_tables r SET rows_read = p.rows
       FROM unnest($2::text[], $3::bigint[]) AS p (label, rows)
       WHERE r.refresh_id = $1 AND r.table_label = p.label`,
      [refreshId, [...progress.keys()], [...progress.values()]],
    );
  }
  const { rows, rowCount } = await pool.query<{ cancel: boolean }>(
    sql`UPDATE refreshes SET heartbeat_at = now() WHERE id = $1 AND state IN ${RUNNING}
     RETURNING cancel_requested_at IS NOT NULL AS cancel`,
    [refreshId],
  );
  given(rowCount);
  return { cancel: rows[0]?.cancel === true };
}

/** Makes a checked master the one that new copies come from. */
export async function finishRefresh(
  pool: pg.Pool,
  refreshId: string,
  { report, size }: { report: LeakReport; size: number },
): Promise<void> {
  await inTransaction(pool, async (client) => {
    const { rows, rowCount } = await client.query<{ source: string; rules: number }>(
      `UPDATE refreshes SET state = 'released', size_bytes = $2, finished_at = now()
       WHERE id = $1 AND state = 'checking' AND cancel_requested_at IS NULL
       RETURNING source_id AS source, rules_version AS rules`,
      [refreshId, Math.round(size)],
    );
    given(rowCount);
    await saveReport(client, refreshId, report);
    // The check counted the rows of every table and found what was read.
    await client.query(
      'UPDATE refresh_tables SET rows_read = rows_chosen, rows_loaded = rows_chosen WHERE refresh_id = $1',
      [refreshId],
    );
    await client.query(
      `UPDATE refresh_tables r SET links_emptied = e.count
       FROM jsonb_to_recordset($2) AS e ("table" text, count bigint)
       WHERE r.refresh_id = $1 AND r.table_label = e."table"`,
      [refreshId, JSON.stringify(report.emptiedLinks)],
    );
    const details = JSON.stringify({ refresh_id: refreshId, rules_version: rows[0]?.rules });
    await client.query(HISTORY, [rows[0]?.source, null, 'refresh.released', details]);
  });
}

const saveReport = (client: pg.ClientBase, refreshId: string, report: LeakReport) =>
  client.query('INSERT INTO checks (refresh_id, passed, report) VALUES ($1, $2, $3)', [
    refreshId,
    report.passed,
    JSON.stringify(report),
  ]);

export interface RefreshEnd {
  /** Ours: names the step, table and column, never a value (FR-REF-07). */
  message: string;
  /** Of a check that found something (FR-CHK-05). */
  report?: LeakReport;
}

/** Failed, or cancelled if somebody asked for that. Does nothing if it ended already. */
export async function failRefresh(
  pool: pg.Pool,
  refreshId: string,
  { message, report }: RefreshEnd,
): Promise<void> {
  await inTransaction(pool, async (client) => {
    const { rows } = await client.query<{
      source: string;
      state: 'failed' | 'cancelled';
      step: string | null;
      message: string | null;
    }>(
      sql`UPDATE refreshes r
       SET state = CASE WHEN c.cancelled THEN 'cancelled' ELSE 'failed' END::refresh_state,
           error_step = r.step, error_message = CASE WHEN NOT c.cancelled THEN $2 END,
           finished_at = now()
       FROM (SELECT id, cancel_requested_at IS NOT NULL AND NOT $3::boolean AS cancelled
             FROM refreshes WHERE id = $1 FOR UPDATE) c
       WHERE r.id = c.id AND r.state IN ${RUNNING}
       RETURNING r.source_id AS source, r.state, r.step, r.error_message AS message`,
      [refreshId, message, report !== undefined],
    );
    const row = rows[0];
    if (!row) return;
    if (report) await saveReport(client, refreshId, report);
    const details = JSON.stringify({
      refresh_id: refreshId,
      step: row.step,
      message: row.message,
    });
    await client.query(HISTORY, [row.source, null, `refresh.${row.state}`, details]);
  });
}

/**
 * Ends refreshes that gave no sign of life for so long. When a worker starts, that is every one
 * that runs: there is one worker only, so nobody works on them (ADR-025).
 */
export async function giveUpRefreshes(pool: pg.Pool, silentForSeconds: number): Promise<number> {
  const { rows } = await pool.query<{ id: string }>(
    sql`SELECT id FROM refreshes WHERE state IN ${RUNNING} AND state <> 'queued'
       AND heartbeat_at <= now() - make_interval(secs => $1)`,
    [silentForSeconds],
  );
  for (const { id } of rows) {
    await failRefresh(pool, id, {
      message: 'The worker stopped in the middle of this refresh.',
    });
  }
  return rows.length;
}

/** Of each source, the last masters stay and older ones go (BR-41). See `mastersInUse`. */
export async function retireMasters(pool: pg.Pool, keep: number): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE refreshes r SET state = 'retired'
     FROM (SELECT id, row_number() OVER (PARTITION BY source_id
                                         ORDER BY finished_at DESC, id DESC) AS place
           FROM refreshes WHERE state = 'released') n
     WHERE r.id = n.id AND n.place > $1 AND r.state = 'released'`,
    [keep],
  );
  return rowCount ?? 0;
}

/** Of these masters, the ones we know, and whether each is still needed. */
export async function mastersInUse(
  pool: pg.Pool,
  names: readonly string[],
): Promise<Map<string, boolean>> {
  const { rows } = await pool.query<{ name: string; used: boolean }>(
    sql`SELECT master_name AS name, state = 'released' OR state IN ${RUNNING} AS used
     FROM refreshes WHERE master_name = ANY ($1)`,
    [names],
  );
  return new Map(rows.map(({ name, used }) => [name, used]));
}
