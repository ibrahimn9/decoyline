import type { Plan } from '@decoyline/engine/plan';
import type pg from 'pg';

import type { ColumnState } from './decisions.ts';
import type { LinkMode } from './slices.ts';
import { inTransaction } from './transaction.ts';

/** Every decision that shapes a slice, as it is now. */
export interface StoredSliceRules {
  rootTableId: string;
  root: { schema: string; name: string };
  share: number;
  rowLimit: number;
  sealedAlwaysInclude: Buffer | null;
  columns: {
    schema: string;
    table: string;
    column: string;
    state: ColumnState;
    maskKind: string | null;
    options: Record<string, unknown>;
    forType: string;
  }[];
  /** Links with a decision, and all links a reviewer added. */
  links: {
    child: { schema: string; name: string };
    parent: { schema: string; name: string };
    childColumns: string[];
    parentColumns: string[];
    onlyWhen: { column: string; equals: string } | null;
    declared: boolean;
    mode: LinkMode | null;
  }[];
  objects: { kind: string; identity: string; keep: boolean; forPrint: Buffer }[];
}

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

/** Read in one snapshot of our database, so that no decision is half there. */
export async function readSliceRules(
  pool: pg.Pool,
  sourceId: string,
): Promise<StoredSliceRules | undefined> {
  return inTransaction(pool, async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const { rows } = await client.query<Omit<StoredSliceRules, 'columns' | 'links' | 'objects'>>(
      `SELECT s.root_table_id AS "rootTableId", s.share::double precision AS share,
              jsonb_build_object('schema', t.schema_name, 'name', t.table_name) AS root,
              s.row_limit::double precision AS "rowLimit",
              s.sealed_always_include AS "sealedAlwaysInclude"
       FROM slice_rules s JOIN source_tables t ON t.id = s.root_table_id WHERE s.source_id = $1`,
      [sourceId],
    );
    if (!rows[0]) return undefined;
    const columns = await client.query<StoredSliceRules['columns'][number]>(
      `SELECT t.schema_name AS schema, t.table_name AS "table", c.column_name AS column, r.state,
              r.mask_kind AS "maskKind", r.options, r.for_type AS "forType"
       FROM column_rules r JOIN source_columns c ON c.id = r.column_id
       JOIN source_tables t ON t.id = c.table_id WHERE t.source_id = $1`,
      [sourceId],
    );
    const links = await client.query<StoredSliceRules['links'][number]>(
      `SELECT jsonb_build_object('schema', c.schema_name, 'name', c.table_name) AS child,
              jsonb_build_object('schema', p.schema_name, 'name', p.table_name) AS parent,
              l.child_columns AS "childColumns", l.parent_columns AS "parentColumns",
              l.only_when AS "onlyWhen", l.declared, r.mode
       FROM source_links l JOIN source_tables c ON c.id = l.child_table_id
       JOIN source_tables p ON p.id = l.parent_table_id LEFT JOIN link_rules r ON r.link_id = l.id
       WHERE l.source_id = $1 AND (NOT l.declared OR r.mode IS NOT NULL) ORDER BY l.id`,
      [sourceId],
    );
    const objects = await client.query<StoredSliceRules['objects'][number]>(
      `SELECT o.kind, o.identity, r.keep, r.for_print AS "forPrint"
       FROM object_rules r JOIN source_objects o ON o.id = r.object_id WHERE o.source_id = $1`,
      [sourceId],
    );
    return { ...rows[0], columns: columns.rows, links: links.rows, objects: objects.rows };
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
