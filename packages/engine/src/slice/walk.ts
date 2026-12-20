import type { ResolvedLink, SliceGraph } from './graph.ts';
import { KeptRows } from './keys.ts';
import type { RowKey } from './keys.ts';

/**
 * What the walk asks of the source. Every key it gives back is printed from the row itself, so one
 * row always has one key, whatever the type (LLD 3 §3).
 */
export interface RowReader {
  /** The chosen share of the root table. */
  chooseRoots(table: number): AsyncIterable<RowKey[]>;
  /** Every row, or null if there are more than `most`. */
  wholeTable(table: number, most: number): Promise<RowKey[] | null>;
  /** The parents these children point at. */
  parentsOf(link: ResolvedLink, children: readonly RowKey[]): Promise<RowKey[]>;
  /** The children that point at these parents. Can be many. */
  childrenOf(link: ResolvedLink, parents: readonly RowKey[]): AsyncIterable<RowKey[]>;
  /** Every child with its parent, for a link without an index: the whole table, once. */
  allPairs(link: ResolvedLink): AsyncIterable<[child: RowKey, parent: RowKey][]>;
  /** The positions in this list of the children that have a value in their link. */
  filled(link: ResolvedLink, children: readonly RowKey[]): Promise<number[]>;
  /** For each of those, the parents it points at. An empty list: it points nowhere. */
  linkEnds(link: ResolvedLink, children: readonly RowKey[]): Promise<Map<number, RowKey[]>>;
}

export interface SliceLimits {
  /** Rows kept in all tables together (FR-SLC-08). */
  rows: number;
  /** Keys held in memory (LLD 3 §4). */
  keys: number;
  /** A table without a path from the root is taken whole up to this many rows (BR-24). */
  wholeTable: number;
}

export interface LinkCounts {
  /** Rows that came into the slice through this link first. */
  added: number;
  /** For soft and cut links: kept rows with a value, and how many of those become empty. */
  filled: number;
  emptied: number;
}

export interface Slice {
  /** By table, in the order of the graph. */
  kept: readonly KeptRows[];
  /** By link, in the order of the graph. */
  links: readonly LinkCounts[];
  takenWhole: readonly boolean[];
}

/** The slice grew over a limit. Nothing was copied. */
export class SliceTooLargeError extends Error {
  override readonly name = 'SliceTooLargeError';
  readonly limit: 'rows' | 'keys';
  readonly most: number;
  /** Position of the link that brought the most rows; null if none brought any. */
  readonly link: number | null;

  constructor(limit: 'rows' | 'keys', most: number, link: number | null) {
    super(`the slice has more than ${most} ${limit}`);
    this.limit = limit;
    this.most = most;
    this.link = link;
  }
}

/** Keys in one question to the source (ADR-004). */
const BATCH = 10_000;
/** A scan for at most this many parents passes them all to the source at once. */
const FEW_PARENTS = 100_000;

export interface WalkOptions {
  limits: SliceLimits;
  /** Rows of the root table that are always included (FR-SLC-02). */
  alwaysInclude: readonly RowKey[];
  hashSeed: number;
  /** Tests make these two small. */
  batch?: number;
  fewParents?: number;
}

/**
 * Chooses the rows of a slice (LLD 3 §3). It always ends, because sets only grow, and the result
 * doesn't depend on the order of the work: a row is kept if some path leads to it.
 */
export async function chooseRows(
  graph: SliceGraph,
  reader: RowReader,
  options: WalkOptions,
): Promise<Slice> {
  const walk = new Walk(graph, reader, options);
  await walk.start();
  while ((await walk.takeParents()) || (await walk.takeChildren()) || (await walk.scanALink()));
  await walk.settleLinks();
  return walk.result();
}

class Walk {
  readonly #graph: SliceGraph;
  readonly #reader: RowReader;
  readonly #options: WalkOptions;
  readonly #batch: number;
  readonly #kept: KeptRows[];
  readonly #counts: LinkCounts[];
  readonly #whole: boolean[];
  /** How far the rows of a table were searched for parents. */
  readonly #parentsDone: number[];
  /** How far the owned rows of a link's parent were searched for children. */
  readonly #childrenDone: number[];
  #total = 0;

  constructor(graph: SliceGraph, reader: RowReader, options: WalkOptions) {
    this.#graph = graph;
    this.#reader = reader;
    this.#options = options;
    this.#batch = options.batch ?? BATCH;
    this.#kept = graph.tables.map(
      ({ keyKind, keyWidth }) => new KeptRows(keyKind, keyWidth, options.hashSeed),
    );
    this.#counts = graph.links.map(() => ({ added: 0, filled: 0, emptied: 0 }));
    this.#whole = graph.tables.map(() => false);
    this.#parentsDone = graph.tables.map(() => 0);
    this.#childrenDone = graph.links.map(() => 0);
  }

  result(): Slice {
    return { kept: this.#kept, links: this.#counts, takenWhole: this.#whole };
  }

  async start(): Promise<void> {
    const { root, tables, connected } = this.#graph;
    this.#add(root, this.#options.alwaysInclude, true, null);
    for await (const keys of this.#reader.chooseRoots(root)) this.#add(root, keys, true, null);

    for (const [table, { hasRows }] of tables.entries()) {
      if (!hasRows || connected[table]) continue;
      const keys = await this.#reader.wholeTable(table, this.#options.limits.wholeTable);
      if (keys === null) continue;
      this.#whole[table] = true;
      this.#add(table, keys, false, null);
    }
  }

  /** One batch of rows that need their parents. False: there is none left. */
  async takeParents(): Promise<boolean> {
    for (const [table, kept] of this.#kept.entries()) {
      const from = this.#parentsDone[table] ?? 0;
      if (from >= kept.size) continue;
      const to = Math.min(kept.size, from + this.#batch);
      for (const [index, link] of this.#graph.links.entries()) {
        if (link.child !== table || (link.mode !== 'follow' && link.mode !== 'required')) continue;
        const children = kept.slice(from, to, this.#bringsItsParent(index));
        if (children.length === 0) continue;
        this.#add(link.parent, await this.#reader.parentsOf(link, children), false, index);
      }
      this.#parentsDone[table] = to;
      return true;
    }
    return false;
  }

  /**
   * If only this link makes rows of a table owned, an owned row came through it, so its parent is
   * kept already and needs no question.
   */
  #bringsItsParent(index: number): boolean {
    const { links, root } = this.#graph;
    const { child, manyParents } = links[index] ?? {};
    const owners = links.filter((link) => link.child === child && link.mode === 'follow');
    return !manyParents && child !== root && owners.length === 1 && owners[0] === links[index];
  }

  /** One batch of owned rows that bring their children. */
  async takeChildren(): Promise<boolean> {
    for (const [index, link] of this.#graph.links.entries()) {
      if (!link.indexed || !this.#isWaiting(index)) continue;
      const from = this.#childrenDone[index] ?? 0;
      const parents = this.#parentOf(link).sliceOwned(from, from + this.#batch);
      for await (const children of this.#reader.childrenOf(link, parents)) {
        this.#add(link.child, children, true, index);
      }
      this.#childrenDone[index] = from + parents.length;
      return true;
    }
    return false;
  }

  /**
   * Reads a whole table for a link without an index. Only when nothing else is left to do, and
   * after the scans that could still add parents, so that once is nearly always enough.
   */
  async scanALink(): Promise<boolean> {
    const waiting = [...this.#graph.links.keys()].filter((index) => this.#isWaiting(index));
    const index = waiting.find((one) => !waiting.some((other) => this.#feeds(other, one)));
    const next = index ?? waiting[0];
    const link = next === undefined ? undefined : this.#graph.links[next];
    if (next === undefined || !link) return false;

    const parents = this.#parentOf(link);
    // A parent added during the scan may have passed unnoticed: the next scan is for those.
    const seen = parents.ownedSize;
    const done = this.#childrenDone[next] ?? 0;
    if (seen - done <= (this.#options.fewParents ?? FEW_PARENTS)) {
      // PostgreSQL still reads the whole table, but sends only the rows we want.
      const wanted = parents.sliceOwned(done, seen);
      for await (const children of this.#reader.childrenOf(link, wanted)) {
        this.#add(link.child, children, true, next);
      }
    } else {
      for await (const pairs of this.#reader.allPairs(link)) {
        const children = pairs.filter(([, parent]) => parents.owns(parent)).map(([child]) => child);
        this.#add(link.child, children, true, next);
      }
    }
    this.#childrenDone[next] = seen;
    return true;
  }

  #isWaiting(index: number): boolean {
    const link = this.#graph.links[index];
    return (
      link?.mode === 'follow' && (this.#childrenDone[index] ?? 0) < this.#parentOf(link).ownedSize
    );
  }

  /** Whether new children of one link can lead to new owned parents of another. */
  #feeds(from: number, to: number): boolean {
    const { links } = this.#graph;
    const target = links[to]?.parent;
    const seen = new Set<number>();
    const path = [links[from]?.child];
    for (let table = path.pop(); table !== undefined; table = path.pop()) {
      if (table === target) return from !== to;
      if (seen.has(table)) continue;
      seen.add(table);
      for (const link of links) {
        if (link.parent === table && link.mode === 'follow') path.push(link.child);
      }
    }
    return false;
  }

  /** Soft and cut links never add a row, so they wait until the sets are final (BR-22). */
  async settleLinks(): Promise<void> {
    for (const [index, link] of this.#graph.links.entries()) {
      const counts = this.#counts[index];
      const children = this.#kept[link.child];
      if (!counts || !children || (link.mode !== 'soft' && link.mode !== 'cut')) continue;
      const parents = this.#parentOf(link);
      for (let from = 0; from < children.size; from += this.#batch) {
        const batch = children.slice(from, from + this.#batch);
        if (link.mode === 'cut') {
          const filled = await this.#reader.filled(link, batch);
          counts.filled += filled.length;
          counts.emptied += filled.length;
          continue;
        }
        const ends = await this.#reader.linkEnds(link, batch);
        counts.filled += ends.size;
        for (const found of ends.values()) if (!staysFilled(found, parents)) counts.emptied += 1;
      }
    }
  }

  #parentOf(link: ResolvedLink): KeptRows {
    const kept = this.#kept[link.parent];
    if (!kept) throw new Error('a link points at a table that is not in the graph');
    return kept;
  }

  #add(table: number, keys: readonly RowKey[], owned: boolean, link: number | null): void {
    const kept = this.#kept[table];
    if (!kept) throw new Error('a row belongs to a table that is not in the graph');
    const counts = link === null ? undefined : this.#counts[link];
    const { rows, keys: budget } = this.#options.limits;
    for (const key of keys) {
      if (!kept.add(key, owned)) continue;
      if (counts) counts.added += 1;
      this.#total += 1;
      if (this.#total > rows) throw new SliceTooLargeError('rows', rows, this.#largest());
      if (this.#total > budget) throw new SliceTooLargeError('keys', budget, this.#largest());
    }
  }

  #largest(): number | null {
    let largest: number | null = null;
    for (const [index, { added }] of this.#counts.entries()) {
      if (added > (largest === null ? 0 : (this.#counts[largest]?.added ?? 0))) largest = index;
    }
    return largest;
  }
}

/** A link over a period can point at several rows, and needs all of them. */
export const staysFilled = (ends: readonly RowKey[], parents: KeptRows): boolean =>
  ends.length > 0 && ends.every((key) => parents.keys.has(key));
