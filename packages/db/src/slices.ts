import type pg from 'pg';

import { DecisionError } from './decisions.ts';
import type { Decider } from './decisions.ts';
import { RequestError } from './refreshes.ts';
import { inTransaction } from './transaction.ts';

export type LinkMode = 'follow' | 'required' | 'soft' | 'cut';

export interface SliceDecision {
  rootTableId: string;
  /** Percent, with at most two decimals. */
  share: number;
  rowLimit: number;
  /**
   * Keys of rows to always include, sealed by the caller, how many they are and how many values
   * each has. Null: none. Left out: those of before stay, unless the root table changes.
   */
  alwaysInclude?: { sealed: Buffer; count: number; width: number } | null;
}

interface StoredSlice {
  root: string;
  share: number;
  row_limit: number;
  always_include: number;
}

const refuse = (
  code: ConstructorParameters<typeof DecisionError>[0],
  message: string,
  ...subjects: string[]
): never => {
  throw new DecisionError(code, message, subjects);
};

/** Saves which rows a slice starts from (FR-SLC-01, FR-SLC-02), as the api. */
export async function saveSlice(
  pool: pg.Pool,
  { sourceId, personId }: Decider,
  decision: SliceDecision,
): Promise<void> {
  const { rootTableId, share, rowLimit, alwaysInclude } = decision;
  const hundredths = share * 100;
  if (!(share >= 0.1 && share <= 100) || Math.abs(hundredths - Math.round(hundredths)) > 1e-9) {
    refuse('out_of_range', 'The share goes from 0.1 to 100 percent, with two decimals at most.');
  }
  if (!Number.isSafeInteger(rowLimit) || rowLimit < 1) {
    refuse('out_of_range', 'The row limit must be a whole number above zero.');
  }
  await inTransaction(pool, async (client) => {
    await lockSource(client, sourceId);
    const table = await findTable(client, sourceId, rootTableId);
    if (table.problem !== null) {
      refuse('cannot_be_copied', 'This table can’t be copied.', rootTableId);
    }
    if (table.keyColumns.length === 0) {
      refuse('no_primary_key', 'A slice starts from a table with a primary key.', rootTableId);
    }
    if (alwaysInclude && alwaysInclude.width !== table.keyColumns.length) {
      refuse(
        'columns_dont_match',
        `Each key of this table has ${table.keyColumns.length} value(s).`,
        rootTableId,
      );
    }
    const before = await storedSlice(client, sourceId);
    // The old keys belong to another table.
    const keys = alwaysInclude === undefined && before?.root !== table.label ? null : alwaysInclude;
    await client.query(
      `INSERT INTO slice_rules (source_id, root_table_id, share, row_limit) VALUES ($1, $2, $3, $4)
       ON CONFLICT (source_id) DO UPDATE
         SET root_table_id = excluded.root_table_id, share = excluded.share,
             row_limit = excluded.row_limit`,
      [sourceId, rootTableId, share, rowLimit],
    );
    if (keys !== undefined) {
      await client.query(
        `UPDATE slice_rules SET sealed_always_include = $2, always_include_count = $3
         WHERE source_id = $1`,
        [sourceId, keys?.sealed ?? null, keys?.count ?? 0],
      );
    }
    const to = await storedSlice(client, sourceId);
    await addHistory(client, sourceId, personId, 'slice.changed', table.label, {
      from: before ?? null,
      to,
    });
  });
}

async function storedSlice(
  client: pg.ClientBase,
  sourceId: string,
): Promise<StoredSlice | undefined> {
  const { rows } = await client.query<StoredSlice>(
    `SELECT concat_ws('.', t.schema_name, t.table_name) AS root, s.share::double precision AS share,
            s.row_limit::double precision AS row_limit, s.always_include_count AS always_include
     FROM slice_rules s JOIN source_tables t ON t.id = s.root_table_id WHERE s.source_id = $1`,
    [sourceId],
  );
  return rows[0];
}

export interface NewLink {
  childTableId: string;
  childColumns: readonly string[];
  parentTableId: string;
  parentColumns: readonly string[];
  /** The link counts only for rows with this text in this column (FR-SLC-05). */
  onlyWhen: { column: string; equals: string } | null;
}

/** Adds a link the source doesn't declare. Whether its types fit is known when it is planned. */
export async function addLink(
  pool: pg.Pool,
  { sourceId, personId }: Decider,
  link: NewLink,
): Promise<string> {
  const { childTableId, childColumns, parentTableId, parentColumns, onlyWhen } = link;
  if (childColumns.length === 0 || childColumns.length !== parentColumns.length) {
    refuse('columns_dont_match', 'Both sides of a link need the same number of columns.');
  }
  return inTransaction(pool, async (client) => {
    await lockSource(client, sourceId);
    const child = await findTable(client, sourceId, childTableId);
    const parent = await findTable(client, sourceId, parentTableId);
    const own = await findColumns(client, childTableId, [
      ...childColumns,
      ...(onlyWhen ? [onlyWhen.column] : []),
    ]);
    await findColumns(client, parentTableId, parentColumns);

    const { rows: same } = await client.query(
      `SELECT FROM source_links
       WHERE child_table_id = $1 AND parent_table_id = $2 AND child_columns = $3
         AND parent_columns = $4 AND only_when IS NOT DISTINCT FROM $5::jsonb`,
      [childTableId, parentTableId, childColumns, parentColumns, onlyWhen],
    );
    if (same.length > 0) refuse('already_there', 'This link exists already.');

    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO source_links (source_id, child_table_id, parent_table_id, child_columns,
                                 parent_columns, only_when, declared, nullable, indexed)
       VALUES ($1, $2, $3, $4, $5, $6, false, $7, false) RETURNING id`,
      [
        sourceId,
        childTableId,
        parentTableId,
        childColumns,
        parentColumns,
        onlyWhen,
        childColumns.some((name) => own.get(name) === true),
      ],
    );
    const id = rows[0]?.id ?? '';
    const subject = linkLabel(child.label, childColumns, parent.label);
    await addHistory(client, sourceId, personId, 'link.added', subject, {
      link_id: id,
      parent_columns: parentColumns,
      only_when: onlyWhen,
    });
    return id;
  });
}

/** Removes a link a reviewer added. One the source declares can only be cut. */
export async function removeLink(
  pool: pg.Pool,
  { sourceId, personId }: Decider,
  linkId: string,
): Promise<void> {
  await inTransaction(pool, async (client) => {
    await lockSource(client, sourceId);
    const link = await findLink(client, sourceId, linkId);
    if (link.declared) {
      refuse('not_added_by_hand', 'The source declares this link. Cut it instead.', linkId);
    }
    await client.query('DELETE FROM source_links WHERE id = $1', [linkId]);
    await addHistory(client, sourceId, personId, 'link.removed', link.label, { link_id: linkId });
  });
}

/** Sets how a link behaves (FR-SLC-06). Null gives it back its default. */
export async function decideLink(
  pool: pg.Pool,
  { sourceId, personId }: Decider,
  linkId: string,
  mode: LinkMode | null,
): Promise<void> {
  await inTransaction(pool, async (client) => {
    await lockSource(client, sourceId);
    const link = await findLink(client, sourceId, linkId);
    if ((mode === 'soft' || mode === 'cut') && !link.nullable) {
      refuse('link_cannot_be_cut', 'This link can’t be empty, so it can’t be cut.', linkId);
    }
    if (mode === null) {
      await client.query('DELETE FROM link_rules WHERE link_id = $1', [linkId]);
    } else {
      await client.query(
        `INSERT INTO link_rules (link_id, mode, decided_by) VALUES ($1, $2, $3)
         ON CONFLICT (link_id) DO UPDATE
           SET mode = excluded.mode, decided_by = excluded.decided_by, decided_at = now()`,
        [linkId, mode, personId],
      );
    }
    await addHistory(client, sourceId, personId, 'link.mode', link.label, {
      link_id: linkId,
      from: link.mode,
      to: mode,
    });
  });
}

/** Asks the worker to count a slice. Returns the plan's id; asking twice gives the same one. */
export async function requestPlan(pool: pg.Pool, sourceId: string): Promise<string> {
  try {
    const { rows } = await pool.query<{ id: string }>('SELECT request_plan($1) AS id', [sourceId]);
    return rows[0]?.id ?? '';
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'P0002') {
      throw new RequestError('no_slice', 'Choose the slice first.');
    }
    throw error;
  }
}

/** Changes of one source's slice wait for each other. The api may not lock the source itself. */
async function lockSource(client: pg.ClientBase, sourceId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('slice:' || $1, 0))", [
    sourceId,
  ]);
}

interface TableRow {
  label: string;
  keyColumns: string[];
  problem: string | null;
}

async function findTable(client: pg.ClientBase, sourceId: string, id: string): Promise<TableRow> {
  const { rows } = await client.query<TableRow>(
    `SELECT concat_ws('.', schema_name, table_name) AS label, key_columns AS "keyColumns", problem
     FROM source_tables WHERE id = $1 AND source_id = $2 AND gone_at IS NULL`,
    [id, sourceId],
  );
  return rows[0] ?? refuse('not_found', 'This table doesn’t exist any more.', id);
}

/** By name, whether each column can be empty. */
async function findColumns(
  client: pg.ClientBase,
  tableId: string,
  names: readonly string[],
): Promise<Map<string, boolean>> {
  const { rows } = await client.query<{ name: string; nullable: boolean }>(
    `SELECT column_name AS name, nullable FROM source_columns
     WHERE table_id = $1 AND column_name = ANY ($2) AND gone_at IS NULL`,
    [tableId, names],
  );
  const found = new Map(rows.map(({ name, nullable }) => [name, nullable]));
  if (names.some((name) => !found.has(name))) {
    refuse('not_found', 'One of these columns doesn’t exist any more.', tableId);
  }
  return found;
}

interface LinkRow {
  label: string;
  declared: boolean;
  nullable: boolean;
  mode: LinkMode | null;
}

async function findLink(client: pg.ClientBase, sourceId: string, id: string): Promise<LinkRow> {
  const { rows } = await client.query<{
    child: string;
    columns: string[];
    parent: string;
    declared: boolean;
    nullable: boolean;
    mode: LinkMode | null;
  }>(
    `SELECT concat_ws('.', c.schema_name, c.table_name) AS child, l.child_columns AS columns,
            concat_ws('.', p.schema_name, p.table_name) AS parent, l.declared, l.nullable, r.mode
     FROM source_links l JOIN source_tables c ON c.id = l.child_table_id
     JOIN source_tables p ON p.id = l.parent_table_id LEFT JOIN link_rules r ON r.link_id = l.id
     WHERE l.id = $1 AND l.source_id = $2`,
    [id, sourceId],
  );
  const row = rows[0] ?? refuse('not_found', 'This link doesn’t exist any more.', id);
  const { child, columns, parent, ...link } = row;
  return { ...link, label: linkLabel(child, columns, parent) };
}

const linkLabel = (child: string, columns: readonly string[], parent: string) =>
  `${child} (${columns.join(', ')}) to ${parent}`;

async function addHistory(
  client: pg.ClientBase,
  sourceId: string,
  personId: string,
  action: string,
  subject: string,
  details: object,
): Promise<void> {
  await client.query(
    'INSERT INTO history (source_id, person_id, action, subject, details) VALUES ($1, $2, $3, $4, $5)',
    [sourceId, personId, action, subject, JSON.stringify(details)],
  );
}
