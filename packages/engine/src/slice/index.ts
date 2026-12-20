export { mayBeEmptied, resolveModes } from './graph.ts';
export type { LinkMode, ResolvedLink, SliceGraph, SliceLink, SliceTable } from './graph.ts';
export { KeptRows, KeySet } from './keys.ts';
export type { KeyKind, RowKey } from './keys.ts';
export { chooseRows, SliceTooLargeError, staysFilled } from './walk.ts';
export type { LinkCounts, RowReader, Slice, SliceLimits, WalkOptions } from './walk.ts';
