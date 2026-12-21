import type { Column, ColumnChange, ColumnRule, ColumnState } from '@decoyline/contracts';

/** What copies hold for a column, and in which of the four states it is shown. */
export interface Shown {
  state: ColumnState;
  text: string;
  /** A fake as it would look: shown in the data font. */
  isExample: boolean;
}

/** Computed columns, and types nobody can copy, are only ever left out: they don't wait. */
export const canBeDecided = ({ generated, problem }: Column) => !generated && problem === null;
export const isWaiting = (column: Column) =>
  column.state === 'needs_review' && canBeDecided(column);

export function shown(column: Column): Shown {
  const plain = (state: ColumnState, text: string): Shown => ({ state, text, isExample: false });
  if (column.generated) return plain('left_out', 'Computed again from the other columns');
  if (column.problem !== null) return plain('left_out', 'Empty');
  switch (column.state) {
    case 'needs_review':
      return plain('needs_review', 'Empty, until somebody decides');
    case 'left_out':
      return plain('left_out', 'Empty');
    case 'kept':
      return plain('kept', 'The original value');
    case 'masked': {
      const kind = column.mask?.kind ?? '';
      if (kind === 'identifier') return plain('masked', 'Same key, remapped');
      if (kind === 'json') return plain('masked', 'Each field by its own rule');
      if (kind === 'blank') return plain('masked', 'Empty');
      const example = column.examples[kind];
      return example === undefined
        ? plain('masked', 'An invented value')
        : { state: 'masked', text: example, isExample: true };
    }
  }
}

/** Keeping anything but plain data needs a reason (FR-COL-05). */
export const needsReason = ({ suggestion }: Column) => suggestion?.kind !== 'plain';

export type Decision = ColumnRule & { column_id: string };

export const keep = (column: Column, reason?: string, names?: string): Decision => ({
  column_id: column.id,
  for_type: column.type,
  state: 'kept',
  ...(reason && { reason }),
  ...(names && { name_hits_reason: names }),
});
export const leaveOut = (column: Column): Decision => ({
  column_id: column.id,
  for_type: column.type,
  state: 'left_out',
});
export const mask = (
  column: Column,
  chosen: { kind: string; options: Record<string, unknown> },
): Decision => ({
  column_id: column.id,
  for_type: column.type,
  state: 'masked',
  mask_kind: chosen.kind,
  options: chosen.options,
});

/** What an undo sends: the decision as it is now, before another one replaces it. */
export const asItIs = (column: Column): Decision => ({
  column_id: column.id,
  for_type: column.type,
  state: column.state,
  mask_kind: column.mask?.kind ?? null,
  options: column.mask?.options ?? {},
  reason: column.reason,
  name_hits_reason: column.name_hits_reason,
});

/** An older decision, put back for the type the column has now. */
export const again = (column: Column, rule: ColumnChange['from']): Decision => ({
  column_id: column.id,
  for_type: column.type,
  state: rule.state,
  mask_kind: rule.mask_kind,
  options: rule.options,
  reason: rule.reason,
  name_hits_reason: rule.name_hits_reason,
});

/** The three ways out for columns that look alike. */
export type Together = 'mask' | 'keep' | 'leave_out';

export interface Group {
  /** The kind of data suggested; null where nothing was recognised. */
  kind: string | null;
  action: Together;
  columns: Column[];
}

/**
 * Waiting columns by what they look like, the most first. JSON isn't here: each one needs its
 * own fields decided. Keeping is offered for plain data only, and that comes last.
 */
export function groups(columns: readonly Column[]): Group[] {
  const found = new Map<string, Group>();
  for (const column of columns) {
    const kind = column.suggestion?.kind ?? null;
    if (!isWaiting(column) || kind === 'json') continue;
    const action = kind === 'plain' ? 'keep' : column.proposed_mask === null ? 'leave_out' : 'mask';
    // Columns of one kind can differ in this: some types have no fake that fits.
    const key = `${action} ${kind ?? ''}`;
    const group = found.get(key) ?? { kind, action, columns: [] };
    group.columns.push(column);
    found.set(key, group);
  }
  return [...found.values()].sort(
    (a, b) =>
      Number(a.action === 'keep') - Number(b.action === 'keep') ||
      b.columns.length - a.columns.length,
  );
}

/** The decision for one column of a group; null where its action doesn't fit it. */
export function together(action: Together, column: Column): Decision | null {
  switch (action) {
    case 'mask':
      return column.proposed_mask && mask(column, column.proposed_mask);
    case 'keep':
      return needsReason(column) ? null : keep(column);
    case 'leave_out':
      return leaveOut(column);
  }
}
