import { createHmac } from 'node:crypto';

import { kindsInText } from '../detect/index.ts';
import { keepsDefinition } from '../mask/index.ts';
import { leaveOut, nameKey } from '../structure/index.ts';
import type { Column, Definition, LeftOut, Structure } from '../structure/index.ts';

/** What was decided about one definition, as stored in object_rules. */
export interface ObjectRule {
  keep: boolean;
  /** The text the person saw, as a fingerprint. The decision holds for this text only. */
  forPrint: Buffer;
}

/** By `objectRuleKey`. */
export type ObjectRules = ReadonlyMap<string, ObjectRule>;

export const objectRuleKey = (kind: string, identity: string): string =>
  JSON.stringify([kind, identity]);

/** Keyed, so it can't be used to guess a short text (LLD 2 §5). */
export const definitionPrint = (key: Buffer, text: string): Buffer =>
  createHmac('sha256', key).update(text).digest();

export const needsDecision = (text: string): boolean => kindsInText(text).length > 0;

/** Definitions that look personal and that nobody kept as they are now (BR-14). */
export const undecidedDefinitions = (
  definitions: readonly Definition[],
  rules: ObjectRules,
  printKey: Buffer,
): Definition[] =>
  definitions.filter(
    ({ kind, identity, text }) =>
      needsDecision(text) &&
      !keepsDefinition(definitionPrint(printKey, text), rules.get(objectRuleKey(kind, identity))),
  );

/** The structure as a copy will have it, and everything it won't have. */
export function structureOfCopy(
  structure: Structure,
  rules: ObjectRules,
  printKey: Buffer,
): { structure: Structure; leftOut: LeftOut } {
  const undecided = undecidedDefinitions(structure.definitions, rules, printKey);
  const leftOut = leaveOut(structure.objects, undecided, needsDecision);
  const tables = structure.tables.map((table) => {
    const key = nameKey(table.schema, table.name);
    const missing = leftOut.missingTables.get(key);
    const change = leftOut.tables.get(key);
    if (missing !== undefined) return { ...table, problem: table.problem ?? missing };
    if (!change) return table;
    return {
      ...table,
      partitionColumns: change.flat ? [] : table.partitionColumns,
      columns: table.columns.map((column): Column => {
        if (!change.columns.has(column.name)) return column;
        const problem = column.type.problem ?? 'its type can’t be in a copy';
        return { ...column, absent: true, type: { ...column.type, problem } };
      }),
    };
  });
  return { structure: { ...structure, tables }, leftOut };
}
