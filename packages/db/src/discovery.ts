import type { Discovery } from '@decoyline/engine/discover';
import { masksFor, suggestMask } from '@decoyline/engine/masks';
import { sql } from '@decoyline/engine/sql';
import type pg from 'pg';

import { inTransaction } from './transaction.ts';

/** How long a decision waits for a table or column that disappeared (LLD 2 §3). */
const KEEP_GONE_DAYS = 90;

export interface ReadingChanges {
  addedTables: number;
  goneTables: number;
  addedColumns: number;
  goneColumns: number;
  /** Their decision no longer holds, so they need review again (BR-11). */
  resetColumns: number;
}

/**
 * Stores what was read and compares it with last time (LLD 2 §3), as the worker. New and retyped
 * columns end up as Needs review. Decisions about everything else stay.
 */
export async function saveDiscovery(
  pool: pg.Pool,
  sourceId: string,
  discovery: Discovery,
): Promise<ReadingChanges> {
  return inTransaction(pool, async (client) => {
    // Two readings of one source wait for each other.
    const { rowCount } = await client.query('SELECT FROM sources WHERE id = $1 FOR UPDATE', [
      sourceId,
    ]);
    if (rowCount === 0) throw new Error('the source was deleted while it was read');

    await forgetLongGone(client, sourceId);
    const tables = await saveTables(client, sourceId, discovery);
    const columns = await saveColumns(client, sourceId, discovery);
    const resetColumns = await resetDecisions(client, sourceId);
    await saveLinks(client, sourceId, discovery);
    await saveObjects(client, sourceId, discovery);

    await client.query(
      `UPDATE sources SET server_version = $2, not_copied = $3, read_error = NULL, checked_at = now()
       WHERE id = $1`,
      [sourceId, discovery.version, JSON.stringify(discovery.notCopied)],
    );
    const changes = {
      addedTables: tables.added,
      goneTables: tables.gone,
      addedColumns: columns.added,
      goneColumns: columns.gone,
      resetColumns,
    };
    if (Object.values(changes).some((count) => count > 0)) {
      await addHistory(client, sourceId, 'source.changed', changes);
    }
    return changes;
  });
}

/** Before anything comes back: after 90 days, a column that returns is a new column. */
async function forgetLongGone(client: pg.ClientBase, sourceId: string): Promise<void> {
  await client.query(
    `DELETE FROM source_columns c USING source_tables t
     WHERE t.id = c.table_id AND t.source_id = $1
       AND c.gone_at < now() - make_interval(days => $2)`,
    [sourceId, KEEP_GONE_DAYS],
  );
  // The root table of a slice stays, so that the plan can say what is wrong.
  await client.query(
    `DELETE FROM source_tables t
     WHERE source_id = $1 AND gone_at < now() - make_interval(days => $2)
       AND NOT EXISTS (SELECT FROM slice_rules s WHERE s.root_table_id = t.id)`,
    [sourceId, KEEP_GONE_DAYS],
  );
}

/** Counts of rows that are new or came back, and of rows that just disappeared. */
interface Difference {
  added: number;
  gone: number;
}

async function saveTables(
  client: pg.ClientBase,
  sourceId: string,
  { tables }: Discovery,
): Promise<Difference> {
  const { rows } = await client.query<{ added: boolean }>(
    `INSERT INTO source_tables (source_id, schema_name, table_name, key_columns, row_estimate, problem)
     SELECT $1, t.schema, t.name, ARRAY(SELECT jsonb_array_elements_text(t."keyColumns")),
            t."rowEstimate", t.problem
     FROM jsonb_to_recordset($2) AS t
       (schema text, name text, "keyColumns" jsonb, "rowEstimate" bigint, problem text)
     ON CONFLICT (source_id, schema_name, table_name) DO UPDATE
       SET key_columns = excluded.key_columns, row_estimate = excluded.row_estimate,
           problem = excluded.problem, gone_at = NULL
     RETURNING old.id IS NULL OR old.gone_at IS NOT NULL AS added`,
    [
      sourceId,
      JSON.stringify(
        tables.map(({ schema, name, keyColumns, rowEstimate, problem }) => ({
          schema,
          name,
          keyColumns,
          rowEstimate: Math.round(rowEstimate),
          problem,
        })),
      ),
    ],
  );
  const { rowCount: gone } = await client.query(
    `UPDATE source_tables t SET gone_at = now()
     WHERE source_id = $1 AND gone_at IS NULL AND NOT EXISTS (
       SELECT FROM jsonb_to_recordset($2) AS n (schema text, name text)
       WHERE n.schema = t.schema_name AND n.name = t.table_name)`,
    [sourceId, JSON.stringify(tables.map(({ schema, name }) => ({ schema, name })))],
  );
  return { added: rows.filter(({ added }) => added).length, gone: gone ?? 0 };
}

async function saveColumns(
  client: pg.ClientBase,
  sourceId: string,
  { tables }: Discovery,
): Promise<Difference> {
  const found = JSON.stringify(
    tables.flatMap(({ schema, name: table, columns }) =>
      columns.map(({ name, typeName, type, nullable, unique, generated, ...rest }) => ({
        schema,
        table,
        name,
        typeName,
        problem: type.problem,
        nullable,
        unique,
        generated,
        kind: rest.suggestion.kind,
        confidence: rest.suggestion.confidence,
        reason: rest.suggestion.reason,
        masks: generated ? [] : masksFor(type),
        proposal:
          generated || rest.suggestion.kind === null
            ? null
            : suggestMask(rest.suggestion.kind, name, type),
        paths: rest.jsonPaths,
        examples: rest.examples,
      })),
    ),
  );
  const { rows } = await client.query<{ added: boolean }>(
    `INSERT INTO source_columns (table_id, column_name, type_name, problem, nullable, is_unique,
                                 generated, suggested, confidence, reason, masks, proposed_mask,
                                 json_paths, examples)
     SELECT t.id, c.name, c."typeName", c.problem, c.nullable, c."unique", c.generated, c.kind,
            c.confidence, c.reason, ARRAY(SELECT jsonb_array_elements_text(c.masks)),
            c.proposal, c.paths, c.examples
     FROM jsonb_to_recordset($2) AS c
       (schema text, "table" text, name text, "typeName" text, problem text, nullable boolean,
        "unique" boolean, generated boolean, kind text, confidence smallint, reason text,
        masks jsonb, proposal jsonb, paths jsonb, examples jsonb)
     JOIN source_tables t
       ON t.source_id = $1 AND t.schema_name = c.schema AND t.table_name = c."table"
     ON CONFLICT (table_id, column_name) DO UPDATE
       SET type_name = excluded.type_name, problem = excluded.problem,
           nullable = excluded.nullable, is_unique = excluded.is_unique,
           generated = excluded.generated, suggested = excluded.suggested,
           confidence = excluded.confidence, reason = excluded.reason, masks = excluded.masks,
           proposed_mask = excluded.proposed_mask, json_paths = excluded.json_paths,
           examples = excluded.examples, gone_at = NULL
     RETURNING old.id IS NULL OR old.gone_at IS NOT NULL AS added`,
    [sourceId, found],
  );
  const { rowCount: gone } = await client.query(
    `UPDATE source_columns c SET gone_at = now() FROM source_tables t
     WHERE t.id = c.table_id AND t.source_id = $1 AND c.gone_at IS NULL AND NOT EXISTS (
       SELECT FROM jsonb_to_recordset($2) AS n (schema text, "table" text, name text)
       WHERE n.schema = t.schema_name AND n."table" = t.table_name AND n.name = c.column_name)`,
    [sourceId, found],
  );
  // The worker may only add a rule with the default state, Needs review (BR-10).
  await client.query(
    `INSERT INTO column_rules (column_id, for_type)
     SELECT c.id, c.type_name FROM source_columns c JOIN source_tables t ON t.id = c.table_id
     WHERE t.source_id = $1 ON CONFLICT (column_id) DO NOTHING`,
    [sourceId],
  );
  return { added: rows.filter(({ added }) => added).length, gone: gone ?? 0 };
}

/** A decision ends when the column's type changes, or when the column can only be left out. */
async function resetDecisions(client: pg.ClientBase, sourceId: string): Promise<number> {
  const { rowCount } = await client.query(
    `WITH changed AS (
       UPDATE column_rules r
       SET state = 'needs_review', mask_kind = NULL, options = '{}', for_type = c.type_name,
           reason = NULL, name_hits_reason = NULL, decided_by = NULL, decided_at = NULL
       FROM source_columns c JOIN source_tables t ON t.id = c.table_id
       WHERE c.id = r.column_id AND t.source_id = $1 AND c.gone_at IS NULL
         AND (r.for_type <> c.type_name
              OR (r.state IN ('kept', 'masked') AND (c.generated OR c.problem IS NOT NULL)))
       RETURNING c.id, t.schema_name, t.table_name, c.column_name,
                 old.state AS old_state, old.mask_kind AS old_kind, old.options AS old_options,
                 old.reason AS old_reason, old.name_hits_reason AS old_names,
                 old.for_type AS old_type, new.for_type AS new_type
     )
     INSERT INTO history (source_id, action, subject, details)
     SELECT $1, 'column.needs_review',
            concat_ws('.', schema_name, table_name, column_name),
            jsonb_build_object('column_id', id, 'why', 'type_changed',
              'from', jsonb_build_object('state', old_state, 'mask_kind', old_kind,
                'options', old_options, 'reason', old_reason,
                'name_hits_reason', old_names, 'for_type', old_type),
              'to', jsonb_build_object('state', 'needs_review', 'mask_kind', NULL,
                'options', '{}'::jsonb, 'reason', NULL, 'for_type', new_type))
     FROM changed WHERE old_state <> 'needs_review'`,
    [sourceId],
  );
  return rowCount ?? 0;
}

/** What was read ($2), with the ids of our tables. */
const FOUND_LINKS = sql`
  SELECT child.id AS child_id, parent.id AS parent_id,
         ARRAY(SELECT jsonb_array_elements_text(l."childColumns")) AS child_columns,
         ARRAY(SELECT jsonb_array_elements_text(l."parentColumns")) AS parent_columns,
         l.nullable, l.indexed
  FROM jsonb_to_recordset($2) AS l (child jsonb, parent jsonb, "childColumns" jsonb,
                                    "parentColumns" jsonb, nullable boolean, indexed boolean)
  JOIN source_tables child ON child.source_id = $1
    AND child.schema_name = l.child ->> 'schema' AND child.table_name = l.child ->> 'name'
  JOIN source_tables parent ON parent.source_id = $1
    AND parent.schema_name = l.parent ->> 'schema' AND parent.table_name = l.parent ->> 'name'`;

/** Links added by a reviewer (not declared) stay as they are. */
const SAME_LINK = sql`s.source_id = $1 AND s.declared
  AND s.child_table_id = f.child_id AND s.parent_table_id = f.parent_id
  AND s.child_columns = f.child_columns AND s.parent_columns = f.parent_columns`;

async function saveLinks(
  client: pg.ClientBase,
  sourceId: string,
  { links, tables }: Discovery,
): Promise<void> {
  const values = [sourceId, JSON.stringify(links)];
  await client.query(
    sql`WITH f AS (${FOUND_LINKS})
    DELETE FROM source_links s
    WHERE s.source_id = $1 AND s.declared AND NOT EXISTS (SELECT FROM f WHERE ${SAME_LINK})`,
    values,
  );
  await client.query(
    sql`WITH f AS (${FOUND_LINKS})
    UPDATE source_links s SET nullable = f.nullable, indexed = f.indexed FROM f WHERE ${SAME_LINK}`,
    values,
  );
  await client.query(
    sql`WITH f AS (${FOUND_LINKS})
    INSERT INTO source_links (source_id, child_table_id, parent_table_id, child_columns,
                              parent_columns, declared, nullable, indexed)
    SELECT $1, child_id, parent_id, child_columns, parent_columns, true, nullable, indexed FROM f
    WHERE NOT EXISTS (SELECT FROM source_links s WHERE ${SAME_LINK})`,
    values,
  );
  // Those a reviewer added: what is true of their columns can change too.
  await client.query(
    `UPDATE source_links l
     SET nullable = EXISTS (SELECT FROM source_columns c
                            WHERE c.table_id = l.child_table_id AND c.gone_at IS NULL
                              AND c.column_name = ANY (l.child_columns) AND c.nullable),
         indexed = EXISTS (
           SELECT FROM jsonb_to_recordset($2) AS i (schema text, name text, columns jsonb)
           JOIN source_tables t ON t.schema_name = i.schema AND t.table_name = i.name
           WHERE t.id = l.child_table_id AND ARRAY(
             SELECT name FROM jsonb_array_elements_text(i.columns) WITH ORDINALITY AS c (name, n)
             WHERE n <= cardinality(l.child_columns)) @> l.child_columns)
     WHERE l.source_id = $1 AND NOT l.declared`,
    [
      sourceId,
      JSON.stringify(
        tables.flatMap(({ schema, name, indexes }) =>
          indexes.map((columns) => ({ schema, name, columns })),
        ),
      ),
    ],
  );
}

/** A decision about an object compares fingerprints, so a changed one needs review by itself. */
async function saveObjects(
  client: pg.ClientBase,
  sourceId: string,
  { objects }: Discovery,
): Promise<void> {
  const found = JSON.stringify(
    objects.map(({ fingerprint, ...object }) => ({
      ...object,
      fingerprint: fingerprint.toString('hex'),
    })),
  );
  await client.query(
    `DELETE FROM source_objects s WHERE source_id = $1 AND NOT EXISTS (
       SELECT FROM jsonb_to_recordset($2) AS o (kind text, identity text)
       WHERE o.kind = s.kind AND o.identity = s.identity)`,
    [sourceId, found],
  );
  await client.query(
    `INSERT INTO source_objects (source_id, kind, identity, fingerprint, reason)
     SELECT $1, kind, identity, decode(fingerprint, 'hex'), reason
     FROM jsonb_to_recordset($2) AS o (kind text, identity text, fingerprint text, reason text)
     ON CONFLICT (source_id, kind, identity) DO UPDATE
       SET fingerprint = excluded.fingerprint, reason = excluded.reason`,
    [sourceId, found],
  );
}

/** What a failed reading may say. Written by us, never by PostgreSQL (BR-31). */
export interface ReadingFailure {
  code: string;
  message: string;
  /** Rights to remove from the account, with the SQL that does it (FR-SRC-02). */
  problems: readonly { problem: string; fix: string | null }[];
}

/** The structure and the decisions of the last good reading stay. */
export async function saveReadingFailure(
  pool: pg.Pool,
  sourceId: string,
  { code, message, problems }: ReadingFailure,
): Promise<void> {
  await inTransaction(pool, async (client) => {
    await client.query('UPDATE sources SET read_error = $2, checked_at = now() WHERE id = $1', [
      sourceId,
      JSON.stringify({ code, message, problems }),
    ]);
    await addHistory(client, sourceId, 'source.read_failed', { code });
  });
}

async function addHistory(
  client: pg.ClientBase,
  sourceId: string,
  action: string,
  details: object,
): Promise<void> {
  await client.query(
    `INSERT INTO history (source_id, action, subject, details)
     SELECT id, $2, name, $3 FROM sources WHERE id = $1`,
    [sourceId, action, JSON.stringify(details)],
  );
}
