/** What a person decided, as stored in column_rules. */
export interface ColumnRule {
  state: 'needs_review' | 'masked' | 'kept' | 'left_out';
  maskKind: string | null;
  options: Readonly<Record<string, unknown>>;
  /** The type the person saw. The decision holds for this type only (BR-11). */
  forType: string;
  /** A person wrote why. The leak check then expects familiar patterns here (FR-CHK-03). */
  explained?: boolean;
  /** Kept, and may hold words that are also somebody's name: a person wrote why (BR-39). */
  allowsNames?: boolean;
}

/** A column as the source has it now. */
export interface ColumnNow {
  typeName: string;
  /** Why it can only be left out, if so: an unknown or composite type. */
  problem: string | null;
  generated: boolean;
}

/** What happens to a column in a refresh. Only `keep` and `mask` read its values. */
export type ColumnAction =
  | { do: 'leave_out' }
  | { do: 'computed' }
  | { do: 'keep' }
  | { do: 'mask'; kind: string; options: Readonly<Record<string, unknown>> };

const LEAVE_OUT: ColumnAction = { do: 'leave_out' };

/**
 * The one place that lets a column into a copy. Every path that isn't a clear, current decision
 * ends in "left out" (ADR-008, BR-10, BR-11).
 */
export function columnAction(column: ColumnNow, rule: ColumnRule | undefined): ColumnAction {
  if (column.generated) return { do: 'computed' };
  if (column.problem !== null || rule?.forType !== column.typeName) return LEAVE_OUT;
  if (rule.state === 'kept') return { do: 'keep' };
  if (rule.state === 'masked' && rule.maskKind !== null && rule.maskKind !== '') {
    return { do: 'mask', kind: rule.maskKind, options: rule.options };
  }
  return LEAVE_OUT;
}

/**
 * A definition that a detector matched is created in a copy only if a person kept exactly this
 * text (BR-14). One that nothing matched never gets here.
 */
export function keepsDefinition(
  fingerprint: Buffer,
  rule: { keep: boolean; forPrint: Buffer } | undefined,
): boolean {
  return rule?.keep === true && rule.forPrint.equals(fingerprint);
}
