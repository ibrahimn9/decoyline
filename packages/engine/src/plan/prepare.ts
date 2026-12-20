import type { ObjectRules } from './definitions.ts';
import { columnsToEmpty } from './empty.ts';
import { asSliceTable } from '../copy/rows.ts';
import { columnAction } from '../mask/index.ts';
import type { ColumnRule } from '../mask/index.ts';
import { resolveModes } from '../slice/index.ts';
import type { LinkMode, RowKey, SliceGraph, SliceLink } from '../slice/index.ts';
import type { Column, Link, Structure, Table, TableName } from '../structure/index.ts';

/** What was decided about a link, or a link the database doesn't declare (FR-SLC-05, FR-SLC-06). */
export interface LinkRule {
  child: TableName;
  parent: TableName;
  childColumns: string[];
  parentColumns: string[];
  onlyWhen: { column: string; equals: string } | null;
  /** False: a reviewer added it. */
  declared: boolean;
  /** Null: the default. */
  mode: LinkMode | null;
}

export interface SliceRules {
  root: TableName;
  /** Percent, from 0.1 to 100. */
  share: number;
  /** Keys a person typed. They can be personal, so no message repeats them. */
  alwaysInclude: readonly RowKey[];
  /** By `columnId`. A column without an entry is undecided, so it is left out. */
  columns: ReadonlyMap<string, ColumnRule>;
  links: readonly LinkRule[];
  /** Definitions without an entry are undecided, so a copy won't have them. */
  objects: ObjectRules;
}

export const columnId = (schema: string, table: string, column: string): string =>
  JSON.stringify([schema, table, column]);

export type NoteCode =
  | 'added_link_unusable'
  | 'always_include_missing'
  | 'based_on_unusable'
  | 'check_fails'
  | 'check_not_tried'
  | 'link_blocked'
  | 'key_out_of_range'
  | 'link_cannot_be_cut'
  | 'link_masked_differently'
  | 'link_not_copied'
  | 'loop_of_required_links'
  | 'mask_does_not_fit'
  | 'may_have_no_partition'
  | 'may_repeat'
  | 'must_be_empty'
  | 'no_blank'
  | 'no_index'
  | 'no_path'
  | 'no_primary_key'
  | 'root_unusable'
  | 'table_not_copied'
  | 'too_many_keys'
  | 'too_many_rows';

/** Something the reviewer should know. Names and counts only, never a value (BR-31). */
export interface Note {
  code: NoteCode;
  message: string;
}

/** The graph and everything that can be said before reading a row. */
export interface PreparedSlice {
  graph: SliceGraph;
  /** In the order of the graph. */
  tables: readonly Table[];
  /** By link: the columns of a child row that become empty if its parent isn't in the slice. */
  empties: readonly (readonly string[])[];
  problems: Note[];
  warnings: Note[];
}

export const nameOf = ({ schema, name }: TableName) => `${schema}.${name}`;
export const sameTable = (a: TableName, b: TableName) => a.schema === b.schema && a.name === b.name;
const sameList = (a: readonly string[], b: readonly string[]) =>
  JSON.stringify(a) === JSON.stringify(b);
export const count = (n: number) => n.toLocaleString('en-US');

type NamedLink = Pick<LinkRule, 'child' | 'childColumns' | 'parent' | 'onlyWhen'>;

/** `sales.orders.customer_id`, or `sales.orders (a, b)`. */
export function linkName({ child, childColumns, onlyWhen, parent }: NamedLink): string {
  const own =
    childColumns.length === 1
      ? `${nameOf(child)}.${childColumns[0] ?? ''}`
      : `${nameOf(child)} (${childColumns.join(', ')})`;
  return onlyWhen ? `${own} to ${nameOf(parent)}` : own;
}

/** Null when the root table can't be used: the reason is the only problem. */
export function prepareSlice(
  structure: Pick<Structure, 'tables' | 'links'>,
  rules: Omit<SliceRules, 'objects'>,
): PreparedSlice | Note {
  const { tables } = structure;
  const position = new Map(tables.map((table, index) => [nameKey(table), index]));
  const root = position.get(nameKey(rules.root));
  const rootTable = root === undefined ? undefined : tables[root];
  const unusable = (why: string): Note => ({
    code: 'root_unusable',
    message: `The slice can't start from ${nameOf(rules.root)}: ${why}.`,
  });
  if (root === undefined || !rootTable) return unusable('the source has no such table');
  if (rootTable.problem !== null) return unusable(rootTable.problem);
  if (rootTable.keyColumns.length === 0) {
    return unusable('it has no primary key, so the same rows could not be chosen again');
  }

  const problems: Note[] = [];
  const warnings: Note[] = [];
  const links: SliceLink[] = [];
  const empties: string[][] = [];
  for (const link of linksToUse(structure, rules.links)) {
    const child = position.get(nameKey(link.child));
    const parent = position.get(nameKey(link.parent));
    const childTable = tables[child ?? -1];
    const parentTable = tables[parent ?? -1];
    if (child === undefined || parent === undefined || !childTable || !parentTable) continue;

    const name = linkName(link);
    if (link.unusable !== null) {
      const message = `${name} isn't used: ${link.unusable}.`;
      warnings.push({ code: 'added_link_unusable', message });
      continue;
    }
    const broken = whyBroken(link, childTable, parentTable, rules.columns);
    let { mode } = link;
    if (broken !== null) {
      if (link.enforced && link.empties === null) {
        problems.push({
          code: 'link_blocked',
          message: `${name} must point at a row of ${nameOf(parentTable)}, but ${broken}.`,
        });
      } else {
        warnings.push({
          code: 'link_not_copied',
          message: `${name} will point nowhere: ${broken}.`,
        });
      }
    } else if ((mode === 'soft' || mode === 'cut') && link.empties === null) {
      problems.push({
        code: 'link_cannot_be_cut',
        message: `${name} can't be empty, so it can't be cut or kept only if present.`,
      });
      mode = null;
    }
    links.push({
      child,
      parent,
      childColumns: link.childColumns,
      parentColumns: link.parentColumns,
      nullable: link.empties !== null,
      enforced: link.enforced,
      manyParents: link.manyParents,
      indexed: link.indexed,
      onlyWhen: link.onlyWhen,
      chosenMode: mode,
      broken,
    });
    empties.push(link.empties ?? []);
  }

  const graph = resolveModes(tables.map(asSliceTable), links, root);
  warnings.push(...warningsOf(graph, tables));
  return { graph, tables, empties, problems, warnings };
}

const nameKey = ({ schema, name }: TableName) => JSON.stringify([schema, name]);

interface UsableLink extends LinkRule {
  /** Null: it can't be emptied. */
  empties: string[] | null;
  enforced: boolean;
  manyParents: boolean;
  period: Link['period'];
  indexed: boolean;
  /** Why a link a reviewer added doesn't fit the source, if so. */
  unusable: string | null;
}

/** The links the source declares, with their decisions, and then those a reviewer added. */
function linksToUse(
  { tables, links }: Pick<Structure, 'tables' | 'links'>,
  rules: readonly LinkRule[],
): UsableLink[] {
  const emptiesOf = (link: Link): string[] | null => {
    const child = tables.find((table) => sameTable(table, link.child));
    const others = links.filter((other) => other !== link && sameTable(other.child, link.child));
    return child ? columnsToEmpty(link, child, others) : null;
  };
  const declared = links.map((link): UsableLink => {
    const rule = rules.find(
      (one) =>
        one.declared &&
        sameTable(one.child, link.child) &&
        sameTable(one.parent, link.parent) &&
        sameList(one.childColumns, link.childColumns) &&
        sameList(one.parentColumns, link.parentColumns),
    );
    return {
      child: link.child,
      parent: link.parent,
      childColumns: link.childColumns,
      parentColumns: link.parentColumns,
      onlyWhen: null,
      declared: true,
      mode: rule?.mode ?? null,
      empties: emptiesOf(link),
      enforced: link.enforced,
      manyParents: link.period !== null,
      period: link.period,
      indexed: link.indexed,
      unusable: null,
    };
  });

  const added = rules.flatMap((rule): UsableLink[] => {
    const child = tables.find((table) => sameTable(table, rule.child));
    const parent = tables.find((table) => sameTable(table, rule.parent));
    // A table that is gone is already shown as a change of the source.
    if (rule.declared || !child || !parent) return [];
    const own = rule.childColumns.map((name) => child.columns.find((c) => c.name === name));
    const to = rule.parentColumns.map((name) => parent.columns.find((c) => c.name === name));
    const unique =
      parent.keyColumns.length > 0 &&
      parent.keyColumns.every((name) => rule.parentColumns.includes(name));
    return [
      {
        ...rule,
        empties: columnsToEmpty({ ...rule, matchFull: false }, child, [
          ...links.filter((link) => sameTable(link.child, child)),
          ...rules
            .filter((other) => other !== rule && !other.declared && sameTable(other.child, child))
            .map((other) => ({ ...other, matchFull: false })),
        ]),
        enforced: false,
        period: null,
        manyParents: !unique && !to.some((column) => column?.unique === true),
        indexed: child.indexes.some((index) => {
          const start = index.slice(0, rule.childColumns.length);
          return rule.childColumns.every((name) => start.includes(name));
        }),
        unusable: whyUnusable(rule, child, own, to),
      },
    ];
  });
  return [...declared, ...added];
}

function whyUnusable(
  { childColumns, parentColumns, onlyWhen }: LinkRule,
  child: Table,
  own: readonly (Column | undefined)[],
  to: readonly (Column | undefined)[],
): string | null {
  if (childColumns.length === 0 || childColumns.length !== parentColumns.length) {
    return 'both sides need the same number of columns';
  }
  if (onlyWhen && !child.columns.some((column) => column.name === onlyWhen.column)) {
    return 'the column of its condition is gone';
  }
  for (const [index, column] of own.entries()) {
    const other = to[index];
    if (!column || !other) return 'one of its columns is gone';
    if (!comparable(column, other)) {
      return `${column.name} (${column.typeName}) can't be compared with ${other.name} (${other.typeName})`;
    }
  }
  return null;
}

/** Types PostgreSQL compares without a cast, for links that no foreign key has vouched for. */
function comparable(a: Column, b: Column): boolean {
  if (a.typeName === b.typeName && a.type.problem === null) return true;
  if ([a, b].some(({ type }) => type.array || type.range || type.problem !== null)) return false;
  const isNumber = ({ type, typeName }: Column) =>
    (type.family === 'integer' || type.family === 'number') &&
    typeName !== 'money' &&
    typeName !== 'oid';
  if (isNumber(a) && isNumber(b)) return true;
  return a.type.family === 'text' && b.type.family === 'text' && sameOperators(a, b);
}

const sameOperators = (a: Column, b: Column) => a.operatorSchema === b.operatorSchema;

/** Why no value can go through a link: the decisions, or the tables themselves. */
function whyBroken(
  { childColumns, parentColumns, period }: UsableLink,
  child: Table,
  parent: Table,
  columns: SliceRules['columns'],
): string | null {
  for (const table of [child, parent]) {
    if (table.problem !== null) return `${nameOf(table)} can't be copied (${table.problem})`;
  }
  const ends: [Table, readonly string[], isPeriod: boolean][] = [
    [child, childColumns, false],
    [parent, parentColumns, false],
    [child, period ? [period[0]] : [], true],
    [parent, period ? [period[1]] : [], true],
  ];
  for (const [table, names, isPeriod] of ends) {
    for (const name of names) {
      const column = table.columns.find((one) => one.name === name);
      if (!column) return `${nameOf(table)}.${name} is gone`;
      const action = columnAction(
        {
          typeName: column.typeName,
          problem: column.type.problem,
          generated: column.generated,
        },
        columns.get(columnId(table.schema, table.name, name)),
      );
      const label = `${nameOf(table)}.${name}`;
      if (action.do === 'leave_out') return `${label} is left out`;
      // It is computed again in the copy, from columns that may be masked.
      if (action.do === 'computed') return `${label} is computed by PostgreSQL`;
      // Two periods that move by a different number of days don't cover each other any more.
      if (isPeriod && action.do === 'mask') return `the period ${label} isn't kept`;
    }
  }
  return null;
}

/** A scan of a smaller table isn't worth a warning. */
const LARGE_TABLE_ROWS = 100_000;

function warningsOf({ links, mandatoryLoops }: SliceGraph, tables: readonly Table[]): Note[] {
  const warnings: Note[] = [];
  for (const link of links) {
    const child = tables[link.child];
    const parent = tables[link.parent];
    if (!child || !parent || link.mode !== 'follow' || link.indexed) continue;
    if (child.rowEstimate < LARGE_TABLE_ROWS) continue;
    warnings.push({
      code: 'no_index',
      message: `${linkName({ ...link, child, parent, childColumns: [...link.childColumns] })} has no index. Reading all ${count(child.rowEstimate)} rows.`,
    });
  }
  for (const loop of mandatoryLoops) {
    const names = loop.map((index) => nameOf(tables[index] ?? { schema: '', name: '' }));
    warnings.push({
      code: 'loop_of_required_links',
      message: `${names.join(', ')} need each other in a loop of links that can't be empty. It is followed completely, which can bring many rows.`,
    });
  }
  for (const table of tables) {
    if (table.problem !== null) {
      warnings.push({
        code: 'table_not_copied',
        message: `${nameOf(table)} can't be copied: ${table.problem}.`,
      });
    } else if (table.keyColumns.length === 0) {
      warnings.push({
        code: 'no_primary_key',
        message: `${nameOf(table)} has no primary key. Its rows are found by their place, which holds for one refresh only.`,
      });
    }
  }
  return warnings;
}
