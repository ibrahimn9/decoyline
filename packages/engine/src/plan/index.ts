export {
  definitionPrint,
  needsDecision,
  objectRuleKey,
  structureOfCopy,
  undecidedDefinitions,
} from './definitions.ts';
export type { ObjectRule, ObjectRules } from './definitions.ts';
export { chooseSlice, DEFAULT_LIMITS, makePlan, planCopy } from './make.ts';
export type {
  ChosenSlice,
  Plan,
  PlannedCopy,
  PlannedLink,
  PlannedTable,
  PlanOptions,
  Reason,
} from './make.ts';
export { prepareMasks } from './masks.ts';
export type { PreparedMasks } from './masks.ts';
export { columnId, nameOf, prepareSlice } from './prepare.ts';
export type { LinkRule, Note, NoteCode, PreparedSlice, SliceRules } from './prepare.ts';
