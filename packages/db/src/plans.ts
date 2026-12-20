import type { Plan } from '@decoyline/engine/plan';
import type pg from 'pg';

import { inTransaction } from './transaction.ts';

/**
 * Marks a plan as running and returns its source; undefined if it is finished or gone. Jobs of
 * one source never run together, so another running plan of it was given up.
 */
export async function startPlan(pool: pg.Pool, planId: string): Promise<string | undefined> {
  return inTransaction(pool, async (client) => {
    const { rows } = await client.query<{ sourceId: string }>(
      `UPDATE plans SET state = 'running' WHERE id = $1 AND state IN ('queued', 'running')
       RETURNING source_id AS "sourceId"`,
      [planId],
    );
    const sourceId = rows[0]?.sourceId;
    if (sourceId !== undefined) {
      await client.query(
        `UPDATE plans SET state = 'failed', finished_at = now(),
                          error = 'The worker stopped before this plan was ready.'
         WHERE source_id = $1 AND state = 'running' AND id <> $2`,
        [sourceId, planId],
      );
    }
    return sourceId;
  });
}

/** Stores names, counts and reasons. A plan never holds a key. */
export async function finishPlan(pool: pg.Pool, planId: string, plan: Plan): Promise<void> {
  await pool.query(
    "UPDATE plans SET state = 'done', result = $2, error = NULL, finished_at = now() WHERE id = $1",
    [planId, JSON.stringify(plan)],
  );
}

/** `message` is ours, never PostgreSQL's (BR-31). */
export async function failPlan(pool: pg.Pool, planId: string, message: string): Promise<void> {
  await pool.query(
    "UPDATE plans SET state = 'failed', error = $2, finished_at = now() WHERE id = $1",
    [planId, message],
  );
}
