import type { Plan } from '@decoyline/engine/plan';
import { sql } from '@decoyline/engine/sql';
import type pg from 'pg';

import type { ColumnState } from './decisions.ts';
import { pageOf } from './pages.ts';
import type { Page, PageRequest } from './pages.ts';
import type { LinkMode } from './slices.ts';

/**
 * Columns that wait for a person. Generated columns and those of a type we can't copy are only
 * ever left out, so they don't wait (the same count as `request_refresh`).
 */
export const WAITING = sql`r.state = 'needs_review' AND c.gone_at IS NULL AND NOT c.generated
  AND c.problem IS NULL`;

export interface TableRow {
  id: string;
  schema: string;
  name: string;
  keyColumns: string[];
  rowEstimate: number;
  problem: string | null;
  columns: number;
  waiting: number;
}

/** The tables of a source that are still there, in the order they were found. */
export async function listTables(
  pool: pg.Pool,
  sourceId: string,
  page: PageRequest,
): Promise<Page<TableRow>> {
  const { rows } = await pool.query<TableRow>(
    // Counted for the whole page at once: one count for each table took most of the time.
    sql`WITH page AS (
          SELECT t.id, t.schema_name AS schema, t.table_name AS name,
                 t.key_columns AS "keyColumns", t.row_estimate::double precision AS "rowEstimate",
                 t.problem
          FROM source_tables t
          WHERE t.source_id = $1 AND t.gone_at IS NULL AND ($2::uuid IS NULL OR t.id > $2)
          ORDER BY t.id LIMIT $3
        ), counts AS (
          SELECT c.table_id, count(*)::integer AS columns,
                 (count(*) FILTER (WHERE ${WAITING}))::integer AS waiting
          FROM source_columns c LEFT JOIN column_rules r ON r.column_id = c.id
          WHERE c.table_id IN (SELECT id FROM page) AND c.gone_at IS NULL
          GROUP BY c.table_id
        )
        SELECT page.*, coalesce(counts.columns, 0) AS columns,
               coalesce(counts.waiting, 0) AS waiting
        FROM page LEFT JOIN counts ON counts.table_id = page.id
        ORDER BY page.id`,
    [sourceId, page.after ?? null, page.limit + 1],
  );
  return pageOf(rows, page.limit);
}

export interface ColumnRow {
  id: string;
  tableId: string;
  table: string;
  name: string;
  type: string;
  nullable: boolean;
  unique: boolean;
  generated: boolean;
  problem: string | null;
  state: ColumnState;
  suggested: string | null;
  confidence: number | null;
  reason: string | null;
  masks: string[];
  proposedMask: { kind: string; options: Record<string, unknown> } | null;
  maskKind: string | null;
  options: Record<string, unknown>;
  ruleReason: string | null;
  nameHitsReason: string | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  jsonPaths: { path: string; kind: string | null }[] | null;
  examples: Record<string, string>;
}

export interface ColumnFilter {
  state?: ColumnState | undefined;
  tableId?: string | undefined;
  kind?: string | undefined;
}

const COLUMN = sql`c.id, c.table_id AS "tableId",
  concat_ws('.', t.schema_name, t.table_name) AS "table", c.column_name AS name,
  c.type_name AS type, c.nullable, c.is_unique AS "unique", c.generated, c.problem, r.state,
  c.suggested, c.confidence::integer AS confidence, c.reason, c.masks,
  c.proposed_mask AS "proposedMask", r.mask_kind AS "maskKind", r.options,
  r.reason AS "ruleReason", r.name_hits_reason AS "nameHitsReason", r.decided_by AS "decidedBy",
  r.decided_at AS "decidedAt", c.json_paths AS "jsonPaths", c.examples`;

/** Columns of a source that are still there, with their decision (FR-COL-01). */
export async function listColumns(
  pool: pg.Pool,
  sourceId: string,
  filter: ColumnFilter,
  page: PageRequest,
): Promise<Page<ColumnRow>> {
  const { rows } = await pool.query<ColumnRow>(
    sql`SELECT ${COLUMN}
        FROM source_columns c JOIN source_tables t ON t.id = c.table_id
        JOIN column_rules r ON r.column_id = c.id
        WHERE t.source_id = $1 AND c.gone_at IS NULL AND t.gone_at IS NULL
          AND ($2::column_state IS NULL OR r.state = $2)
          AND ($3::uuid IS NULL OR c.table_id = $3)
          AND ($4::text IS NULL OR c.suggested = $4)
          AND ($5::uuid IS NULL OR c.id > $5)
        ORDER BY c.id LIMIT $6`,
    [
      sourceId,
      filter.state ?? null,
      filter.tableId ?? null,
      filter.kind ?? null,
      page.after ?? null,
      page.limit + 1,
    ],
  );
  return pageOf(rows, page.limit);
}

export interface RulesState {
  waiting: number;
  rulesChanged: boolean;
}

/** After a decision: what still waits, and whether the next refresh will use new rules. */
export async function rulesState(pool: pg.Pool, sourceId: string): Promise<RulesState> {
  const { rows } = await pool.query<RulesState>(
    sql`SELECT (SELECT count(*)::integer FROM column_rules r
                JOIN source_columns c ON c.id = r.column_id
                JOIN source_tables t ON t.id = c.table_id
                WHERE t.source_id = $1 AND t.gone_at IS NULL AND ${WAITING}) AS waiting,
               current_rules($1) IS DISTINCT FROM
                 (SELECT v.rules FROM rule_versions v WHERE v.source_id = $1
                  ORDER BY v.version DESC LIMIT 1) AS "rulesChanged"`,
    [sourceId],
  );
  return rows[0] ?? { waiting: 0, rulesChanged: false };
}

export interface StoredColumnRule {
  state: ColumnState;
  mask_kind: string | null;
  options: Record<string, unknown>;
  reason: string | null;
  name_hits_reason?: string | null;
  for_type: string;
}

export interface ColumnChangeRow {
  id: string;
  at: Date;
  byId: string | null;
  byName: string | null;
  action: string;
  from: StoredColumnRule;
  to: StoredColumnRule;
}

/** Who decided what about one column, the newest first (FR-COL-06). */
export async function columnHistory(
  pool: pg.Pool,
  sourceId: string,
  columnId: string,
  page: PageRequest,
): Promise<Page<ColumnChangeRow>> {
  const { rows } = await pool.query<ColumnChangeRow>(
    `SELECT h.id, h.created_at AS at, p.id AS "byId", p.name AS "byName", h.action,
            h.details -> 'from' AS "from", h.details -> 'to' AS "to"
     FROM history h LEFT JOIN people p ON p.id = h.person_id
     WHERE h.source_id = $1 AND h.details ? 'column_id' AND h.details ->> 'column_id' = $2
       AND ($3::uuid IS NULL OR h.id < $3)
     ORDER BY h.id DESC LIMIT $4`,
    [sourceId, columnId, page.after ?? null, page.limit + 1],
  );
  return pageOf(rows, page.limit);
}

export interface ObjectRow {
  id: string;
  kind: string;
  identity: string;
  reason: string;
  fingerprint: Buffer;
  rule: {
    keep: boolean;
    reason: string;
    decidedBy: string;
    decidedAt: string;
    current: boolean;
  } | null;
}

const OBJECT = sql`o.id, o.kind, o.identity, o.reason, o.fingerprint,
  CASE WHEN r.object_id IS NULL THEN NULL ELSE
    jsonb_build_object('keep', r.keep, 'reason', r.reason, 'decidedBy', r.decided_by,
                       'decidedAt', r.decided_at, 'current', r.for_print = o.fingerprint)
  END AS rule`;

/** Definitions that may hold personal data, with their decision (FR-COL-09, BR-14). */
export async function listObjects(
  pool: pg.Pool,
  sourceId: string,
  page: PageRequest,
): Promise<Page<ObjectRow>> {
  const { rows } = await pool.query<ObjectRow>(
    sql`SELECT ${OBJECT} FROM source_objects o LEFT JOIN object_rules r ON r.object_id = o.id
        WHERE o.source_id = $1 AND ($2::uuid IS NULL OR o.id > $2) ORDER BY o.id LIMIT $3`,
    [sourceId, page.after ?? null, page.limit + 1],
  );
  return pageOf(rows, page.limit);
}

export async function findObject(pool: pg.Pool, objectId: string): Promise<ObjectRow | undefined> {
  const { rows } = await pool.query<ObjectRow>(
    sql`SELECT ${OBJECT} FROM source_objects o LEFT JOIN object_rules r ON r.object_id = o.id
        WHERE o.id = $1`,
    [objectId],
  );
  return rows[0];
}

export interface SliceRow {
  rootTableId: string;
  root: string;
  share: number;
  rowLimit: number;
  alwaysInclude: number;
}

export async function findSlice(pool: pg.Pool, sourceId: string): Promise<SliceRow | undefined> {
  const { rows } = await pool.query<SliceRow>(
    `SELECT s.root_table_id AS "rootTableId", concat_ws('.', t.schema_name, t.table_name) AS root,
            s.share::double precision AS share, s.row_limit::double precision AS "rowLimit",
            s.always_include_count AS "alwaysInclude"
     FROM slice_rules s JOIN source_tables t ON t.id = s.root_table_id WHERE s.source_id = $1`,
    [sourceId],
  );
  return rows[0];
}

export interface LinkRow {
  id: string;
  childTableId: string;
  child: string;
  childColumns: string[];
  parentTableId: string;
  parent: string;
  parentColumns: string[];
  onlyWhen: { column: string; equals: string } | null;
  declared: boolean;
  nullable: boolean;
  indexed: boolean;
  mode: LinkMode | null;
}

const LINK = sql`l.id, l.child_table_id AS "childTableId",
  concat_ws('.', c.schema_name, c.table_name) AS child, l.child_columns AS "childColumns",
  l.parent_table_id AS "parentTableId", concat_ws('.', p.schema_name, p.table_name) AS parent,
  l.parent_columns AS "parentColumns", l.only_when AS "onlyWhen", l.declared, l.nullable,
  l.indexed, r.mode`;
const LINK_FROM = sql`source_links l JOIN source_tables c ON c.id = l.child_table_id
  JOIN source_tables p ON p.id = l.parent_table_id LEFT JOIN link_rules r ON r.link_id = l.id`;

/** Links between tables that are still there: declared ones and those a reviewer added. */
export async function listLinks(
  pool: pg.Pool,
  sourceId: string,
  page: PageRequest,
): Promise<Page<LinkRow>> {
  const { rows } = await pool.query<LinkRow>(
    sql`SELECT ${LINK} FROM ${LINK_FROM}
        WHERE l.source_id = $1 AND c.gone_at IS NULL AND p.gone_at IS NULL
          AND ($2::uuid IS NULL OR l.id > $2)
        ORDER BY l.id LIMIT $3`,
    [sourceId, page.after ?? null, page.limit + 1],
  );
  return pageOf(rows, page.limit);
}

export async function findLink(pool: pg.Pool, linkId: string): Promise<LinkRow | undefined> {
  const { rows } = await pool.query<LinkRow>(
    sql`SELECT ${LINK} FROM ${LINK_FROM} WHERE l.id = $1`,
    [linkId],
  );
  return rows[0];
}

export interface PlanRow {
  id: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  createdAt: Date;
  finishedAt: Date | null;
  error: string | null;
  /** As the engine made it. */
  result: Plan | null;
}

export async function findPlan(pool: pg.Pool, planId: string): Promise<PlanRow | undefined> {
  const { rows } = await pool.query<PlanRow>(
    `SELECT id, state, created_at AS "createdAt", finished_at AS "finishedAt", error, result
     FROM plans WHERE id = $1`,
    [planId],
  );
  return rows[0];
}

/** The plans of a source, the newest first: the slice screen shows the last count (FR-SLC-07). */
export async function listPlans(
  pool: pg.Pool,
  sourceId: string,
  page: PageRequest,
): Promise<Page<PlanRow>> {
  const { rows } = await pool.query<PlanRow>(
    `SELECT id, state, created_at AS "createdAt", finished_at AS "finishedAt", error, result
     FROM plans WHERE source_id = $1 AND ($2::uuid IS NULL OR id < $2)
     ORDER BY id DESC LIMIT $3`,
    [sourceId, page.after ?? null, page.limit + 1],
  );
  return pageOf(rows, page.limit);
}
