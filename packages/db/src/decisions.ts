import { InvalidMaskError, readMask } from '@decoyline/engine/masks';
import type pg from 'pg';

import { inTransaction } from './transaction.ts';

export type DecisionErrorCode =
  | 'not_found'
  | 'reason_required'
  | 'names_only_in_kept'
  | 'mask_kind_required'
  | 'mask_does_not_fit'
  | 'mask_options_refused'
  | 'cannot_be_copied'
  | 'changed'
  | 'nothing_to_undo'
  | 'out_of_range'
  | 'no_primary_key'
  | 'columns_dont_match'
  | 'already_there'
  | 'not_added_by_hand'
  | 'link_cannot_be_cut';

/** Names what it is about by id, so that the caller can show it. Nothing was saved. */
export class DecisionError extends Error {
  override readonly name = 'DecisionError';
  readonly code: DecisionErrorCode;
  readonly subjects: readonly string[];

  constructor(code: DecisionErrorCode, message: string, subjects: readonly string[]) {
    super(message);
    this.code = code;
    this.subjects = subjects;
  }
}

export type ColumnState = 'needs_review' | 'masked' | 'kept' | 'left_out';

export interface ColumnDecision {
  columnId: string;
  /** The type the person saw. If it changed since, nothing is saved (BR-11). */
  forType: string;
  state: ColumnState;
  maskKind?: string | null;
  options?: Record<string, unknown>;
  reason?: string | null;
  /** Only of a kept column: why words that are also somebody's name may be in it (BR-39). */
  nameHitsReason?: string | null;
}

interface ColumnRow {
  id: string;
  label: string;
  typeName: string;
  problem: string | null;
  generated: boolean;
  suggested: string | null;
  masks: string[];
  rule: StoredRule;
}

/** As written in history, so that it can be put back. */
interface StoredRule {
  state: ColumnState;
  mask_kind: string | null;
  options: Record<string, unknown>;
  reason: string | null;
  /** Not in entries of before this could be decided. */
  name_hits_reason?: string | null;
  for_type: string;
}

export interface Decider {
  sourceId: string;
  personId: string;
}

/**
 * Saves decisions for one or several columns, all or nothing (FR-COL-04), and writes who decided
 * what in history (FR-COL-06). Whether this person may decide is checked by the caller.
 */
export async function decideColumns(
  pool: pg.Pool,
  { sourceId, personId }: Decider,
  decisions: readonly ColumnDecision[],
): Promise<void> {
  await inTransaction(pool, (client) => saveDecisions(client, sourceId, personId, decisions));
}

/** Puts back what the column had before the last change. Undoing twice does it again. */
export async function undoColumnDecision(
  pool: pg.Pool,
  { sourceId, personId }: Decider,
  columnId: string,
): Promise<void> {
  await inTransaction(pool, async (client) => {
    // Locked first, so that the last change can't be followed by another one meanwhile.
    await lockColumns(client, sourceId, [columnId]);
    const { rows } = await client.query<{ from: StoredRule }>(
      `SELECT details -> 'from' AS "from" FROM history
       WHERE source_id = $1 AND details ->> 'column_id' = $2 AND details ? 'column_id'
       ORDER BY id DESC LIMIT 1`,
      [sourceId, columnId],
    );
    const before = rows[0]?.from;
    if (!before) {
      throw new DecisionError('nothing_to_undo', 'This column has no earlier decision.', [
        columnId,
      ]);
    }
    await saveDecisions(client, sourceId, personId, [
      {
        columnId,
        forType: before.for_type,
        state: before.state,
        maskKind: before.mask_kind,
        options: before.options,
        reason: before.reason,
        nameHitsReason: before.name_hits_reason ?? null,
      },
    ]);
  });
}

async function lockColumns(
  client: pg.ClientBase,
  sourceId: string,
  ids: readonly string[],
): Promise<Map<string, ColumnRow>> {
  // In id order, so that two groups can't each wait for a column of the other.
  const { rows } = await client.query<ColumnRow>(
    `SELECT c.id, concat_ws('.', t.schema_name, t.table_name, c.column_name) AS label,
            c.type_name AS "typeName", c.problem, c.generated, c.suggested, c.masks,
            jsonb_build_object('state', r.state, 'mask_kind', r.mask_kind, 'options', r.options,
                               'reason', r.reason, 'name_hits_reason', r.name_hits_reason,
                               'for_type', r.for_type) AS rule
     FROM column_rules r
     JOIN source_columns c ON c.id = r.column_id JOIN source_tables t ON t.id = c.table_id
     WHERE t.source_id = $1 AND c.id = ANY ($2::uuid[]) AND c.gone_at IS NULL
     ORDER BY c.id FOR UPDATE OF r`,
    [sourceId, ids],
  );
  return new Map(rows.map((row) => [row.id, row]));
}

async function saveDecisions(
  client: pg.ClientBase,
  sourceId: string,
  personId: string,
  decisions: readonly ColumnDecision[],
): Promise<void> {
  const ids = decisions.map(({ columnId }) => columnId);
  if (new Set(ids).size !== ids.length) throw new Error('a column appears twice in one decision');
  const columns = await lockColumns(client, sourceId, ids);

  const refuse = (
    code: DecisionErrorCode,
    message: string,
    wrong: (decision: ColumnDecision, column: ColumnRow | undefined) => boolean,
  ) => {
    const subjects = decisions.filter((d) => wrong(d, columns.get(d.columnId)));
    if (subjects.length > 0) {
      throw new DecisionError(
        code,
        message,
        subjects.map(({ columnId }) => columnId),
      );
    }
  };
  const copied = ({ state }: ColumnDecision) => state === 'kept' || state === 'masked';
  refuse('not_found', 'This column doesn’t exist any more.', (_, column) => !column);
  refuse(
    'changed',
    'The type of this column changed. Look at it again.',
    (decision, column) => column?.typeName !== decision.forType,
  );
  refuse(
    'cannot_be_copied',
    'This column can only be left out.',
    (d, column) => copied(d) && (column?.generated === true || column?.problem !== null),
  );
  refuse(
    'mask_kind_required',
    'Say what to replace the values with.',
    (d) => (d.state === 'masked') !== Boolean(d.maskKind),
  );
  refuse(
    'mask_does_not_fit',
    'This column can’t hold this kind of fake.',
    ({ maskKind }, column) => Boolean(maskKind) && !column?.masks.includes(maskKind ?? ''),
  );
  refuseOptions(decisions);
  // Anything but plain data: "can't tell" may be personal too (FR-COL-05).
  refuse(
    'reason_required',
    'This may be personal data. Say why it can be kept.',
    (d, column) => d.state === 'kept' && column?.suggested !== 'plain' && !d.reason?.trim(),
  );

  refuse(
    'names_only_in_kept',
    'Names can only be allowed in a column that is kept.',
    (d) => d.state !== 'kept' && Boolean(d.nameHitsReason?.trim()),
  );

  for (const decision of decisions) {
    const column = columns.get(decision.columnId);
    if (!column) continue;
    const to: StoredRule = {
      state: decision.state,
      mask_kind: decision.maskKind ?? null,
      options: decision.state === 'masked' ? (decision.options ?? {}) : {},
      reason: decision.reason?.trim() ?? null,
      name_hits_reason: decision.nameHitsReason?.trim() || null,
      for_type: decision.forType,
    };
    await client.query(
      `UPDATE column_rules
       SET state = $2::column_state, mask_kind = $3, options = $4, reason = $5, for_type = $6,
           name_hits_reason = $8,
           decided_by = CASE WHEN $2 = 'needs_review' THEN NULL ELSE $7::uuid END,
           decided_at = CASE WHEN $2 = 'needs_review' THEN NULL ELSE now() END
       WHERE column_id = $1`,
      [
        column.id,
        to.state,
        to.mask_kind,
        JSON.stringify(to.options),
        to.reason,
        to.for_type,
        personId,
        to.name_hits_reason,
      ],
    );
    await client.query(
      'INSERT INTO history (source_id, person_id, action, subject, details) VALUES ($1, $2, $3, $4, $5)',
      [
        sourceId,
        personId,
        `column.${to.state}`,
        column.label,
        JSON.stringify({ column_id: column.id, from: column.rule, to }),
      ],
    );
  }
}

/** Says what is wrong with the first. All that are wrong are named. */
function refuseOptions(decisions: readonly ColumnDecision[]): void {
  const wrong = decisions.flatMap(({ columnId, maskKind, options }) => {
    if (!maskKind) return [];
    try {
      readMask(maskKind, options ?? {});
      return [];
    } catch (error) {
      if (!(error instanceof InvalidMaskError)) throw error;
      return { columnId, message: error.message };
    }
  });
  if (wrong[0]) {
    throw new DecisionError(
      'mask_options_refused',
      wrong[0].message,
      wrong.map(({ columnId }) => columnId),
    );
  }
}

export interface ObjectDecision {
  objectId: string;
  /** The definition the person was asked about. If it changed since, nothing is saved. */
  fingerprint: Buffer;
  keep: boolean;
  reason: string;
}

/** Keeps or leaves out a definition that looks personal (FR-COL-09, BR-14). */
export async function decideObject(
  pool: pg.Pool,
  { sourceId, personId }: Decider,
  { objectId, fingerprint, keep, reason }: ObjectDecision,
): Promise<void> {
  if (reason.trim() === '') {
    throw new DecisionError('reason_required', 'Say why.', [objectId]);
  }
  await inTransaction(pool, async (client) => {
    const { rows } = await client.query<{ label: string; same: boolean }>(
      `SELECT kind || ' ' || identity AS label, fingerprint = $3 AS same
       FROM source_objects WHERE id = $1 AND source_id = $2`,
      [objectId, sourceId, fingerprint],
    );
    const object = rows[0];
    if (!object) throw new DecisionError('not_found', 'This doesn’t exist any more.', [objectId]);
    if (!object.same) {
      throw new DecisionError('changed', 'This definition changed. Look at it again.', [objectId]);
    }
    // for_print is what makes this safe without a lock: it names the definition decided about.
    await client.query(
      `INSERT INTO object_rules (object_id, keep, for_print, reason, decided_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (object_id) DO UPDATE
         SET keep = excluded.keep, for_print = excluded.for_print, reason = excluded.reason,
             decided_by = excluded.decided_by, decided_at = now()`,
      [objectId, keep, fingerprint, reason.trim(), personId],
    );
    await client.query(
      'INSERT INTO history (source_id, person_id, action, subject, details) VALUES ($1, $2, $3, $4, $5)',
      [
        sourceId,
        personId,
        keep ? 'object.kept' : 'object.left_out',
        object.label,
        JSON.stringify({ object_id: objectId, reason: reason.trim() }),
      ],
    );
  });
}
