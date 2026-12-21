import { sql } from '@decoyline/engine/sql';
import type pg from 'pg';

import { WAITING } from './structure-api.ts';

export interface SourceNumbers {
  id: string;
  waitingColumns: number;
  waitingObjects: number;
  /** Seconds since 1970. Null before the first released master. */
  releasedAt: number | null;
  dataAsOf: number | null;
  released: number;
  failed: number;
  cancelled: number;
  checksPassed: number;
  checksFailed: number;
  copiesRequested: number;
  copiesReady: number;
  copiesClosed: number;
}

/** What the metrics say about each source: ids, counts and times, never a name (NFR-OPS-02). */
export async function sourceNumbers(pool: pg.Pool): Promise<SourceNumbers[]> {
  const { rows } = await pool.query<SourceNumbers>(
    sql`SELECT s.id,
               (SELECT count(*)::integer FROM column_rules r
                JOIN source_columns c ON c.id = r.column_id
                JOIN source_tables t ON t.id = c.table_id
                WHERE t.source_id = s.id AND t.gone_at IS NULL AND ${WAITING}) AS "waitingColumns",
               (SELECT count(*)::integer FROM source_objects o
                LEFT JOIN object_rules r ON r.object_id = o.id
                WHERE o.source_id = s.id
                  AND r.for_print IS DISTINCT FROM o.fingerprint) AS "waitingObjects",
               r."releasedAt", r."dataAsOf", r.released, r.failed, r.cancelled,
               k."checksPassed", k."checksFailed",
               c."copiesRequested", c."copiesReady", c."copiesClosed"
        FROM sources s
        CROSS JOIN LATERAL (
          SELECT extract(epoch FROM max(finished_at) FILTER (WHERE state = 'released'))::float8
                   AS "releasedAt",
                 extract(epoch FROM max(data_as_of) FILTER (WHERE state = 'released'))::float8
                   AS "dataAsOf",
                 count(*) FILTER (WHERE state IN ('released', 'retired', 'withdrawn'))::integer
                   AS released,
                 count(*) FILTER (WHERE state = 'failed')::integer AS failed,
                 count(*) FILTER (WHERE state = 'cancelled')::integer AS cancelled
          FROM refreshes WHERE source_id = s.id) r
        CROSS JOIN LATERAL (
          SELECT count(*) FILTER (WHERE k.passed)::integer AS "checksPassed",
                 count(*) FILTER (WHERE NOT k.passed)::integer AS "checksFailed"
          FROM checks k JOIN refreshes f ON f.id = k.refresh_id WHERE f.source_id = s.id) k
        CROSS JOIN LATERAL (
          SELECT count(*) FILTER (WHERE state = 'requested')::integer AS "copiesRequested",
                 count(*) FILTER (WHERE state = 'ready')::integer AS "copiesReady",
                 count(*) FILTER (WHERE state = 'closed')::integer AS "copiesClosed"
          FROM copies WHERE source_id = s.id) c
        WHERE s.removing_at IS NULL ORDER BY s.id`,
  );
  return rows;
}

export async function ping(pool: pg.Pool): Promise<void> {
  await pool.query('SELECT 1');
}
