import type { KeyKind } from './keys.ts';

export type LinkMode = 'follow' | 'required' | 'soft' | 'cut';

export interface SliceTable {
  schema: string;
  name: string;
  /** How its rows are named in memory. `width` is the number of key columns. */
  keyKind: KeyKind;
  keyWidth: number;
  /** False: none of its rows can be copied, or it isn't there. */
  hasRows: boolean;
  /** About how many rows it has, from the source's statistics. */
  rows: number;
}

/** From a child, which holds the reference, to its parent. Tables are positions in a list. */
export interface SliceLink {
  child: number;
  parent: number;
  childColumns: readonly string[];
  parentColumns: readonly string[];
  /** It can be emptied. */
  nullable: boolean;
  /** PostgreSQL guarantees that the parent exists. */
  enforced: boolean;
  /** A child row can point at several parents, as a link over a period does. It needs them all. */
  manyParents: boolean;
  /** An index can find the child rows of a parent. */
  indexed: boolean;
  /** `subject_type` must be `Order` for this link to count (FR-SLC-05). */
  onlyWhen: { column: string; equals: string } | null;
  /** What a reviewer decided (FR-SLC-06). */
  chosenMode: LinkMode | null;
  /** Why nothing can go through it: a column is left out, or a table can't be copied. */
  broken: string | null;
}

export interface ResolvedLink extends SliceLink {
  mode: LinkMode;
}

export interface SliceGraph {
  root: number;
  tables: readonly SliceTable[];
  links: readonly ResolvedLink[];
  /** By table: a path of follow links leads to it from the root. */
  reached: readonly boolean[];
  /** By table: it is reached, or a reached table points at it. The rest has no path (BR-24). */
  connected: readonly boolean[];
  /** Groups of tables in a loop of links that can't be emptied. It is followed completely. */
  mandatoryLoops: readonly (readonly number[])[];
}

/** A link that can't be empty can't be cut either (BR-23). */
export const mayBeEmptied = (link: Pick<SliceLink, 'nullable'>): boolean => link.nullable;

/**
 * Gives each link its mode (LLD 3 §1). The answer depends only on the structure and the decisions,
 * never on the order in which tables or links were read.
 */
export function resolveModes(
  tables: readonly SliceTable[],
  links: readonly SliceLink[],
  root: number,
): SliceGraph {
  const modes = new Map<SliceLink, LinkMode>();
  for (const link of links) {
    if (link.broken !== null) modes.set(link, 'cut');
    else if (link.chosenMode !== null) modes.set(link, link.chosenMode);
  }
  // A link that is cut doesn't connect anything, so it isn't part of a loop.
  const connecting = links.filter((link) => modes.get(link) !== 'cut');
  const reached = followFromRoot(tables, connecting, root, modes);

  const loop = loopsOf(tables.length, connecting);
  for (const link of connecting) {
    if (modes.has(link)) continue;
    const inLoop = loop[link.child] === loop[link.parent];
    modes.set(link, inLoop && mayBeEmptied(link) ? 'soft' : 'required');
  }
  const resolved = links.map((link) => ({ ...link, mode: modes.get(link) ?? 'required' }));
  return {
    root,
    tables,
    links: resolved,
    reached,
    connected: withParents(reached, resolved),
    mandatoryLoops: mandatoryLoops(tables.length, connecting),
  };
}

/** Level by level from the root: the first link that reaches a table owns it (ADR-019). */
function followFromRoot(
  tables: readonly SliceTable[],
  links: readonly SliceLink[],
  root: number,
  modes: Map<SliceLink, LinkMode>,
): boolean[] {
  const name = (index: number) => [tables[index]?.schema ?? '', tables[index]?.name ?? ''];
  const order = (link: SliceLink) =>
    JSON.stringify([link.childColumns, name(link.parent), link.parentColumns, link.onlyWhen]);
  const better = (a: SliceLink, b: SliceLink) =>
    a.nullable === b.nullable ? order(a) < order(b) : !a.nullable;

  const reached = tables.map((_, index) => index === root);
  for (let level = [root]; level.length > 0;) {
    const next = new Set<number>();
    const taken = new Set<number>();
    const owner = new Map<number, SliceLink>();
    for (const link of links) {
      if (!level.includes(link.parent)) continue;
      const chosen = modes.get(link);
      if (chosen !== undefined && chosen !== 'follow') continue;
      // `Order` and `Product` comments have different owners, so each such link brings its own.
      const brings = chosen === 'follow' || (link.onlyWhen !== null && link.child !== root);
      if (brings) modes.set(link, 'follow');
      if (reached[link.child]) continue;
      if (brings) {
        next.add(link.child);
        if (link.onlyWhen === null) taken.add(link.child);
      } else {
        const current = owner.get(link.child);
        if (!current || better(link, current)) owner.set(link.child, link);
      }
    }
    for (const [child, link] of owner) {
      // A reviewer already said which link brings these rows.
      if (taken.has(child)) continue;
      modes.set(link, 'follow');
      next.add(child);
    }
    for (const child of next) reached[child] = true;
    level = [...next];
  }
  return reached;
}

/** Adds the tables that others point at, and those that these point at in turn. */
function withParents(tables: readonly boolean[], links: readonly ResolvedLink[]): boolean[] {
  const connected = [...tables];
  const path = connected.flatMap((yes, index) => (yes ? [index] : []));
  for (let table = path.pop(); table !== undefined; table = path.pop()) {
    for (const { child, parent, mode } of links) {
      if (child !== table || mode === 'cut' || connected[parent]) continue;
      connected[parent] = true;
      path.push(parent);
    }
  }
  return connected;
}

/**
 * Numbers the groups of tables that can all reach each other (Tarjan's algorithm, without
 * recursion: a chain of tables can be long).
 */
function loopsOf(size: number, links: readonly SliceLink[]): number[] {
  const parents: number[][] = Array.from({ length: size }, () => []);
  for (const { child, parent } of links) parents[child]?.push(parent);

  const group = new Array<number>(size).fill(-1);
  const found = new Array<number>(size).fill(-1);
  const lowest = new Array<number>(size).fill(0);
  const waiting: number[] = [];
  let counter = 0;

  for (let start = 0; start < size; start += 1) {
    if (found[start] !== -1) continue;
    const path: { table: number; next: number }[] = [{ table: start, next: 0 }];
    while (path.length > 0) {
      const step = path[path.length - 1] as { table: number; next: number };
      const { table } = step;
      if (step.next === 0) {
        found[table] = lowest[table] = counter;
        counter += 1;
        waiting.push(table);
      }
      const parent = parents[table]?.[step.next];
      step.next += 1;
      if (parent !== undefined) {
        if (found[parent] === -1) path.push({ table: parent, next: 0 });
        else if (group[parent] === -1) {
          lowest[table] = Math.min(lowest[table] ?? 0, found[parent] ?? 0);
        }
        continue;
      }
      path.pop();
      const below = path.at(-1)?.table;
      if (below !== undefined) {
        lowest[below] = Math.min(lowest[below] ?? 0, lowest[table] ?? 0);
      }
      if (lowest[table] === found[table]) {
        for (let member = -1; member !== table;) {
          member = waiting.pop() ?? table;
          group[member] = table;
        }
      }
    }
  }
  return group;
}

function mandatoryLoops(size: number, links: readonly SliceLink[]): number[][] {
  const mandatory = links.filter((link) => !mayBeEmptied(link));
  const group = loopsOf(size, mandatory);
  const inLoop = new Map<number, Set<number>>();
  for (const { child, parent } of mandatory) {
    const id = group[child];
    if (id === undefined || id !== group[parent]) continue;
    const members = inLoop.get(id) ?? new Set();
    inLoop.set(id, members.add(child).add(parent));
  }
  return [...inLoop.values()].map((members) => [...members].sort((a, b) => a - b));
}
