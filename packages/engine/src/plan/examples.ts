import { inventedValue } from './invented.ts';
import { roomOf } from './masks.ts';
import { masksFor, maskTable, MaskError, readMask, suggestMask } from '../mask/index.ts';
import type { MaskedColumn, MaskKind, MaskSettings, SharedKey } from '../mask/index.ts';
import type { Column } from '../structure/index.ts';
import type { Kind } from '../detect/index.ts';

/** Written here on purpose, and used for nothing else: an example must say nothing of a real key. */
const EXAMPLE_KEY = Buffer.alloc(32, 'an example, and never a real key');
const EXAMPLE = 57;

/** These have no fake to show: one is empty, and the other keeps the shape of each value. */
const WITHOUT_EXAMPLE: ReadonlySet<MaskKind> = new Set(['blank', 'json']);

/**
 * How each kind of fake looks in a column (FR-COL-07, ADR-027): one invented value, masked with a
 * key that everybody can read. Pure: it gets the column's name and type, and none of its values.
 */
export function exampleFakes(
  column: Pick<Column, 'name' | 'type' | 'nullable' | 'unique' | 'generated'> & {
    suggestion: { kind: Kind | null };
  },
  settings: MaskSettings,
): Partial<Record<MaskKind, string>> {
  const { name, type, nullable, unique, generated, suggestion } = column;
  if (generated) return {};
  const proposed = suggestion.kind === null ? null : suggestMask(suggestion.kind, name, type);
  const key: SharedKey = {
    name: 'example',
    room: roomOf(column),
    bits: type.base === 'int8' ? 52 : 30,
    ignoreCase: false,
    ignoreEnd: false,
  };
  const examples: Partial<Record<MaskKind, string>> = {};
  for (const kind of masksFor(type)) {
    if (WITHOUT_EXAMPLE.has(kind)) continue;
    const mask = readMask(kind, proposed?.kind === kind ? proposed.options : {});
    const masked: MaskedColumn = {
      name,
      type,
      nullable,
      unique,
      firstLabel: null,
      treatment: { do: 'mask', mask, key },
    };
    try {
      const fake = maskOne(masked, settings);
      if (fake !== null) examples[kind] = fake;
    } catch (error) {
      // Too little room for this kind: the plan says so if somebody chooses it.
      if (!(error instanceof MaskError)) throw error;
    }
  }
  return examples;
}

function maskOne(masked: MaskedColumn, settings: MaskSettings): string | null {
  const table = { label: '', columns: [masked], about: null, basedOn: new Map() };
  const [row] = maskTable(table, EXAMPLE_KEY, settings, new Map()).apply([
    [inventedValue(masked, EXAMPLE)],
  ]);
  return row?.[0] ?? null;
}
