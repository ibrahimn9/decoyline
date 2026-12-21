import { columnId, count, nameOf } from './prepare.ts';
import type { Note, PreparedSlice, SliceRules } from './prepare.ts';
import {
  blankOf,
  columnAction,
  groupColumns,
  InvalidMaskError,
  leastRoom,
  masksFor,
  readMask,
  variety,
} from '../mask/index.ts';
import type {
  About,
  ColumnTreatment,
  KeyGroup,
  Mask,
  MaskedColumn,
  SharedKey,
  TableToMask,
  TextMask,
} from '../mask/index.ts';
import { nameKey } from '../structure/index.ts';
import type { Column, LeftOut, Structure, Table } from '../structure/index.ts';

/** How each table is masked, and everything that can be said before reading a row. */
export interface PreparedMasks {
  /** In the order of the slice graph. */
  tables: readonly TableToMask[];
  problems: Note[];
  warnings: Note[];
}

interface Place {
  table: Table;
  column: Column;
  id: string;
  label: string;
}

/** Deterministic from the value alone, and different for different values: fit for a link. */
const FOR_LINKS: ReadonlySet<Mask['kind']> = new Set([
  'name',
  'email',
  'phone',
  'address',
  'company',
  'date_of_birth',
  'card',
  'iban',
  'ip',
  'url',
  'identifier',
]);

/** Turns the decisions into masks, and says which can't work (FR-MSK-03 to FR-MSK-05). */
export function prepareMasks(
  { tables, graph }: Pick<PreparedSlice, 'tables' | 'graph'>,
  { firstLabels, enums }: Pick<Structure, 'firstLabels' | 'enums'>,
  rules: Pick<SliceRules, 'columns'>,
  { labels: renamed }: Pick<LeftOut, 'labels'>,
): PreparedMasks {
  const problems: Note[] = [];
  const warnings: Note[] = [];
  const places = new Map<string, Place>();
  for (const table of tables) {
    for (const column of table.columns) {
      const id = columnId(table.schema, table.name, column.name);
      places.set(id, { table, column, id, label: `${nameOf(table)}.${column.name}` });
    }
  }
  const groups = groupColumns(
    graph.links.flatMap((link) => {
      const child = tables[link.child];
      const parent = tables[link.parent];
      if (!child || !parent || link.broken !== null || link.mode === 'cut') return [];
      return link.childColumns.map((name, i) => ({
        child: columnId(child.schema, child.name, name),
        parent: columnId(parent.schema, parent.name, link.parentColumns[i] ?? ''),
      }));
    }),
  );

  const masks = new Map<string, Mask>();
  const decisions = new Map<string, 'keep' | 'leave_out' | 'computed'>();
  for (const { column, id, label } of places.values()) {
    const { typeName, type, generated } = column;
    const action = columnAction(
      { typeName, problem: type.problem, generated },
      rules.columns.get(id),
    );
    if (action.do !== 'mask') {
      decisions.set(id, action.do);
      continue;
    }
    try {
      const mask = readMask(action.kind, action.options);
      masks.set(id, mask);
      if (!masksFor(type).includes(mask.kind)) {
        problems.push({
          code: 'mask_does_not_fit',
          message: `${label} is ${typeName}, which can't hold this kind of fake. Choose another one.`,
        });
      }
    } catch (error) {
      if (!(error instanceof InvalidMaskError)) throw error;
      problems.push({ code: 'mask_does_not_fit', message: `${label}: ${error.message}` });
    }
  }

  problems.push(...checkGroups(groups, places, masks));

  const aboutColumn = (place: Place): About => ({
    columns: [place.column.name],
    name: groups.get(place.id)?.name ?? place.id,
    ignoreCase: sharedKey(place, groups.get(place.id), places).ignoreCase,
  });

  const prepared = tables.map((table): TableToMask => {
    const basedOn = new Map<string, About>();
    const label = nameOf(table);
    const hasKey = table.keyColumns.length > 0;
    const columns = table.columns.flatMap((column): MaskedColumn[] => {
      const id = columnId(table.schema, table.name, column.name);
      const place = places.get(id);
      const decision = decisions.get(id);
      if (!place || decision === 'computed' || column.absent) return [];
      const mask = masks.get(id);
      const key = sharedKey(place, groups.get(id), places);
      if (mask) {
        const on = mask.basedOn;
        const other = on === null ? undefined : places.get(columnId(table.schema, table.name, on));
        if (on !== null && (!other || other.column.type.problem !== null || on === column.name)) {
          problems.push({
            code: 'based_on_unusable',
            message: `${place.label} is based on a column of ${label} that can't be used for it.`,
          });
        } else if (on !== null && other) {
          basedOn.set(on, aboutColumn(other));
        } else if (mask.kind === 'date' && !hasKey) {
          problems.push({
            code: 'based_on_unusable',
            message: `${place.label}: ${label} has no primary key. Say which column the dates go with.`,
          });
        }
        problems.push(...checkRoom(place, mask, key));
        if (table.partitionColumns.includes(column.name)) {
          warnings.push({
            code: 'may_have_no_partition',
            message: `${place.label} chooses the partition of a row. The refresh fails if a fake has none.`,
          });
        }
      }
      // Nobody can decide to keep or mask it, so it must not stop everything.
      const lifted =
        column.type.problem !== null && !column.nullable && !table.keyColumns.includes(column.name);
      if (lifted) {
        warnings.push({
          code: 'must_be_empty',
          message: `${place.label} can only be left out, but may not be empty. The copy allows it to be empty.`,
        });
      }
      const treatment: ColumnTreatment = mask
        ? { do: 'mask', mask, key }
        : { do: decision === 'keep' ? 'keep' : 'leave_out' };
      const own = enums.get(column.typeName);
      const labels = own && renamed.get(nameKey(own.schema, own.name));
      const masked: MaskedColumn = {
        name: column.name,
        type: column.type,
        nullable: column.nullable || lifted,
        unique: table.uniqueSets.some((set) => set.includes(column.name)),
        firstLabel: firstLabels.get(column.typeName) ?? null,
        ...(labels && { labels }),
        treatment,
      };
      if (isBlank(masked) && !blankOf(masked)) {
        const others = table.uniqueSets.some(
          (set) => set.length === 1 && set.includes(column.name),
        );
        // Beside other columns it may repeat. The plan then says so.
        if (!others && blankOf({ ...masked, unique: false })) return [{ ...masked, unique: false }];
        problems.push({
          code: 'no_blank',
          message: `${place.label} can't be empty and has no blank${column.type.problem === null ? ': keep it or mask it' : ', so its table can’t be copied'}.`,
        });
      }
      return [masked];
    });
    return {
      label,
      columns,
      about: hasKey
        ? {
            columns: table.keyColumns,
            name: JSON.stringify([table.schema, table.name]),
            ignoreCase: false,
          }
        : null,
      basedOn,
    };
  });
  return { tables: prepared, problems, warnings };
}

const isBlank = ({ treatment }: MaskedColumn) =>
  treatment.do === 'leave_out' || (treatment.do === 'mask' && treatment.mask.kind === 'blank');

/** Both sides of a link must be kept, or replaced in exactly the same way. */
function checkGroups(
  groups: ReadonlyMap<string, KeyGroup>,
  places: ReadonlyMap<string, Place>,
  masks: ReadonlyMap<string, Mask>,
): Note[] {
  const problems: Note[] = [];
  for (const { members } of new Set(groups.values())) {
    const labels = members.map((id) => places.get(id)?.label ?? '').join(', ');
    const ways = new Set(members.map((id) => JSON.stringify(masks.get(id) ?? null)));
    const mask = masks.get(members[0] ?? '');
    if (ways.size > 1) {
      problems.push({
        code: 'link_masked_differently',
        message: `${labels} are joined by links, so they need the same decision: all kept, or all with the same fake.`,
      });
    } else if (mask && (!FOR_LINKS.has(mask.kind) || mask.basedOn !== null)) {
      const types = members.map((id) => places.get(id)?.column.type);
      const offered = types.every((type) => type && masksFor(type).includes('identifier'));
      problems.push({
        code: 'link_masked_differently',
        message: `${labels} are joined by links. ${
          offered
            ? `This kind of fake can't keep them joined: choose "identifier", or keep them.`
            : `No fake for their type can keep them joined, so they can only be kept.`
        }`,
      });
    }
  }
  return problems;
}

/** FR-MSK-05. `smallint` and others never get here: no kind that needs room fits them. */
function checkRoom({ label, column }: Place, mask: Mask, { room }: SharedKey): Note[] {
  if (column.type.family !== 'text' || !isTextMask(mask) || room >= leastRoom(mask)) return [];
  return [
    {
      code: 'mask_does_not_fit',
      message: `${label} holds ${count(room)} characters, and this kind of fake needs ${count(leastRoom(mask))}. Choose another one.`,
    },
  ];
}

const NOT_TEXT: ReadonlySet<Mask['kind']> = new Set([
  'date_of_birth',
  'date',
  'amount',
  'json',
  'blank',
]);
const isTextMask = (mask: Mask): mask is TextMask & { basedOn: string | null } =>
  !NOT_TEXT.has(mask.kind);

function sharedKey(
  place: Place,
  group: KeyGroup | undefined,
  places: ReadonlyMap<string, Place>,
): SharedKey {
  const columns = group
    ? group.members.flatMap((id) => places.get(id)?.column ?? [])
    : [place.column];
  return {
    name: group?.name ?? place.id,
    room: Math.min(...columns.map(roomOf)),
    bits: columns.every(({ type }) => type.base === 'int8') ? 52 : 30,
    // Alone, a name in a `citext` column gets the same fake as in a `text` column.
    ignoreCase: columns.some(({ type }) => type.base === 'citext') && group !== undefined,
    ignoreEnd: columns.some(({ type }) => type.base === 'bpchar'),
  };
}

/** The most characters a column holds. A `name` has 63 bytes, and a letter can take two. */
export function roomOf({ type: { base, modifier } }: Pick<Column, 'type'>): number {
  if (base === 'name') return 31;
  return (base === 'varchar' || base === 'bpchar') && modifier >= 4 ? modifier - 4 : Infinity;
}

/** Different fakes a column can have; Infinity if two originals never share one. */
function varietyOf({ type, treatment, ...column }: MaskedColumn): number {
  if (treatment.do === 'keep') return Infinity;
  if (treatment.do === 'leave_out') return column.nullable || column.unique ? Infinity : 1;
  const { mask, key } = treatment;
  switch (mask.kind) {
    case 'blank':
      return column.nullable || column.unique ? Infinity : 1;
    case 'identifier':
      if (type.family === 'integer' || type.family === 'uuid') return Infinity;
      return type.family === 'network' ? 2 ** 40 : variety(mask, key.room);
    case 'date_of_birth':
    case 'date':
      return 180;
    case 'amount':
      return 1_000;
    case 'json':
      return 1;
    case 'name':
    case 'email':
    case 'phone':
    case 'address':
    case 'company':
    case 'card':
    case 'iban':
    case 'ip':
    case 'url':
    case 'free_text':
      return variety(mask, key.room);
  }
}

/** A refresh may fail once in a thousand because two originals got the same fake. */
const ACCEPTED = 1 / 1_000;

/**
 * Columns that must not repeat, and whose fakes are too few for the rows of the slice (FR-MSK-03).
 * In a set of several columns it may still work, so that is a warning.
 */
export function checkRepeats(
  tables: readonly Table[],
  masks: readonly TableToMask[],
  rows: readonly number[],
): { problems: Note[]; warnings: Note[] } {
  const problems: Note[] = [];
  const warnings: Note[] = [];
  for (const [index, table] of tables.entries()) {
    const n = rows[index] ?? 0;
    const columns = new Map(masks[index]?.columns.map((column) => [column.name, column]));
    const sets = table.uniqueSets.map((set) =>
      set.map((name) => {
        const column = columns.get(name);
        return { name, fakes: column ? varietyOf(column) : Infinity };
      }),
    );
    const safe = sets.filter((set) => set.every(({ fakes }) => fakes === Infinity));
    for (const set of sets) {
      if (safe.some((other) => other.every(({ name }) => set.some((one) => one.name === name)))) {
        continue;
      }
      const limited = set.filter(({ fakes }) => fakes !== Infinity);
      const possible = limited.reduce((product, { fakes }) => product * fakes, 1);
      if ((n * (n - 1)) / 2 / possible <= ACCEPTED) continue;
      const label = `${nameOf(table)}.${limited.map(({ name }) => name).join(', ')}`;
      if (set.length === 1) {
        problems.push({
          code: 'may_repeat',
          message: `${label} must not repeat, and this kind of fake has too few different values for ${count(n)} rows. ${otherKind(columns.get(limited[0]?.name ?? ''))}`,
        });
      } else {
        warnings.push({
          code: 'may_repeat',
          message: `${label} must not repeat together with other columns, and has few different fakes. The refresh fails if two rows become the same.`,
        });
      }
    }
  }
  return { problems, warnings };
}

function otherKind(column: MaskedColumn | undefined): string {
  const kind = column?.treatment.do === 'mask' ? column.treatment.mask.kind : null;
  if (kind === 'phone') return 'Choose the format that can’t be dialled.';
  if (kind === 'ip') return 'Choose version 6.';
  return 'Choose another kind, or keep it.';
}
