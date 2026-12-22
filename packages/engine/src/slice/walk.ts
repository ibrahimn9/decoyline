import type { ResolvedLink, SliceGraph } from './graph.ts';
import { KeptRows, OWNED, TOLD } from './keys.ts';
import type { RowKey } from './keys.ts';
import { inOrder } from './ordered.ts';
import type { Effect, Work } from './ordered.ts';

/** Some rows, and for each link that was asked along: the parents they point at. */
export interface FoundRows {
  keys: RowKey[];
  parents: RowKey[][];
}

/**
 * What the walk asks of the source. Every key it gives back is printed from the row itself, so one
 * row always has one key, whatever the type (LLD 3 §3).
 */
export interface RowReader {
  /** Questions it can answer at the same time. */
  readonly lanes: number;
  /** Whether a row of the child says by itself which parent it points at. */
  tellsParent(link: ResolvedLink): boolean;
  /** Whether it finds the children of many parents in one read of the child table, in order. */
  readsWhole(link: ResolvedLink): boolean;
  /** The chosen share of the root table. `along`: links whose parents each row tells. */
  chooseRoots(table: number, along: readonly ResolvedLink[]): AsyncIterable<FoundRows>;
  /** Every row, or null if there are more than `most`. */
  wholeTable(table: number, most: number): Promise<RowKey[] | null>;
  /** The parents these children point at. */
  parentsOf(link: ResolvedLink, children: readonly RowKey[]): Promise<RowKey[]>;
  /** The children that point at these parents. Can be many. `along`: as for the root table. */
  childrenOf(
    link: ResolvedLink,
    parents: readonly RowKey[],
    along: readonly ResolvedLink[],
  ): AsyncIterable<FoundRows>;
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
/**
 * When this share of a table's rows wait for their children, it is cheaper to read the child
 * table once than to look each one up: almost every page has one of them.
 */
const SCAN_SHARE = 0.01;
/** Keys in one question that reads a whole table. Each costs the source some memory. */
const MOST_KEYS = 1_000_000;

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
  await inOrder(reader.lanes, walk.start());
  for (let round = walk.scanRound(); round.length > 0; round = walk.scanRound()) {
    await inOrder(reader.lanes, (isIdle) =>
      round.length > 0 ? round.splice(0) : walk.follow(isIdle),
    );
  }
  await inOrder(reader.lanes, walk.settle());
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
  /** By link: how far the rows of the child were searched for parents. */
  readonly #parentsDone: number[];
  /** By link: how far the owned rows of the parent were searched for children. */
  readonly #childrenDone: number[];
  /** By link: every row found through another link tells its parent too. */
  readonly #isTold: boolean[];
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
    this.#parentsDone = graph.links.map(() => 0);
    this.#childrenDone = graph.links.map(() => 0);
    this.#isTold = graph.links.map((link) => needsParent(link) && reader.tellsParent(link));
  }

  result(): Slice {
    return { kept: this.#kept, links: this.#counts, takenWhole: this.#whole };
  }

  /** The first questions, and then all that follow from their answers. */
  start(): (isIdle: boolean) => Work[] {
    const { root, tables, connected } = this.#graph;
    this.#add(root, this.#options.alwaysInclude, OWNED, null);
    const along = this.#along(root, null);
    const roots = this.#found(root, null, along, () =>
      this.#reader.chooseRoots(
        root,
        along.map(({ link }) => link),
      ),
    );
    const wholes = tables.flatMap(({ hasRows }, table) =>
      hasRows && connected[table] !== true ? [this.#takeWhole(table)] : [],
    );
    const first = [roots, ...wholes];
    return (isIdle) => (first.length > 0 ? first.splice(0) : this.follow(isIdle));
  }

  #takeWhole(table: number): Work {
    const { wholeTable } = this.#options.limits;
    return once(
      () => this.#reader.wholeTable(table, wholeTable),
      (keys) => {
        if (keys === null) return;
        this.#whole[table] = true;
        this.#add(table, keys, 0, null);
      },
    );
  }

  /**
   * Full batches of rows whose parents or children nobody asked for yet. When nothing else is left
   * to do, also those that aren't full.
   */
  readonly follow = (isIdle: boolean): Work[] => {
    const fewest = isIdle ? 1 : this.#batch;
    const work: Work[] = [];
    for (const [index, link] of this.#graph.links.entries()) {
      const children = this.#kept[link.child];
      if (needsParent(link) && children) {
        for (let from = this.#parentsDone[index] ?? 0; children.size - from >= fewest;) {
          const to = Math.min(children.size, from + this.#batch);
          work.push(this.#askForParents(index, from, to));
          this.#parentsDone[index] = from = to;
        }
      }
      if (link.mode !== 'follow' || !link.indexed || this.#readsLater(link)) continue;
      const { ownedSize } = this.#parentOf(link);
      for (let from = this.#childrenDone[index] ?? 0; ownedSize - from >= fewest;) {
        const to = Math.min(ownedSize, from + this.#batch);
        work.push(this.#askForChildren(index, link, from, to));
        this.#childrenDone[index] = from = to;
      }
    }
    return work;
  };

  #askForParents(index: number, from: number, to: number): Work {
    const { links } = this.#graph;
    const link = links[index];
    const kept = link && this.#kept[link.child];
    if (!link || !kept) throw new Error('a link is not in the graph');
    const without =
      (this.#isTold[index] === true ? TOLD : 0) | (this.#bringsItsParent(index) ? OWNED : 0);
    const reader = this.#reader;
    const add = (parents: RowKey[]) => {
      this.#add(link.parent, parents, 0, index);
    };
    return async function* () {
      const children = kept.slice(from, to, without);
      if (children.length === 0) return;
      const parents = await reader.parentsOf(link, children);
      yield () => {
        add(parents);
      };
    };
  }

  #askForChildren(index: number, link: ResolvedLink, from: number, to: number): Work {
    const along = this.#along(link.child, index);
    return this.#found(link.child, index, along, () =>
      this.#reader.childrenOf(
        link,
        this.#parentOf(link).sliceOwned(from, to),
        along.map((one) => one.link),
      ),
    );
  }

  /** The links whose parents come together with rows of this table that were found through `by`. */
  #along(table: number, by: number | null): { index: number; link: ResolvedLink }[] {
    return this.#graph.links.flatMap((link, index) =>
      // The parent the row was found through is kept already.
      link.child === table && index !== by && this.#isTold[index] === true ? [{ index, link }] : [],
    );
  }

  /** Owned rows of one table, and the parents they told. */
  #found(
    table: number,
    by: number | null,
    along: readonly { index: number; link: ResolvedLink }[],
    ask: () => AsyncIterable<FoundRows>,
  ): Work {
    const apply = ({ keys, parents }: FoundRows): Effect => {
      return () => {
        this.#add(table, keys, OWNED | TOLD, by);
        for (const [i, { index, link }] of along.entries()) {
          this.#add(link.parent, parents[i] ?? [], 0, index);
        }
      };
    };
    return async function* () {
      for await (const rows of ask()) yield apply(rows);
    };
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

  /** So many parents are owned that their children wait for one read of the whole table. */
  #readsLater(link: ResolvedLink): boolean {
    const rows = this.#graph.tables[link.parent]?.rows ?? 0;
    return this.#reader.readsWhole(link) && this.#parentOf(link).ownedSize >= SCAN_SHARE * rows;
  }

  /**
   * Reads whole tables, for links without an index and for those with many parents waiting. Only
   * when nothing else is left to do, and after the reads that could still add parents, so that
   * once is nearly always enough. Links that can't add parents to each other are read together.
   */
  scanRound(): Work[] {
    const waiting = [...this.#graph.links.keys()].filter((index) => this.#isWaiting(index));
    const free = waiting.filter((one) => !waiting.some((other) => this.#feeds(other, one)));
    return (free.length > 0 ? free : waiting.slice(0, 1)).flatMap((index) => this.#scan(index));
  }

  #scan(index: number): Work[] {
    const link = this.#graph.links[index];
    if (!link) return [];
    const parents = this.#parentOf(link);
    // A parent added during the read may have passed unnoticed: the next round is for those.
    const seen = parents.ownedSize;
    const done = this.#childrenDone[index] ?? 0;
    this.#childrenDone[index] = seen;
    const rows = this.#graph.tables[link.parent]?.rows ?? 0;
    const many = !link.indexed || seen - done >= SCAN_SHARE * rows;
    if (this.#reader.readsWhole(link) || link.indexed) {
      const size = this.#reader.readsWhole(link) && many ? MOST_KEYS : this.#batch;
      return Array.from({ length: Math.ceil((seen - done) / size) }, (_, i) =>
        this.#askForChildren(index, link, done + i * size, Math.min(seen, done + (i + 1) * size)),
      );
    }
    if (seen - done <= (this.#options.fewParents ?? FEW_PARENTS)) {
      // PostgreSQL still reads the whole table, but sends only the rows we want.
      return [this.#askForChildren(index, link, done, seen)];
    }
    const reader = this.#reader;
    const add = (pairs: [RowKey, RowKey][]) => {
      const children = pairs.filter(([, parent]) => parents.owns(parent)).map(([child]) => child);
      this.#add(link.child, children, OWNED, index);
    };
    return [
      async function* () {
        for await (const pairs of reader.allPairs(link)) {
          yield () => {
            add(pairs);
          };
        }
      },
    ];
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
  settle(): () => Work[] {
    const work = this.#graph.links.flatMap((link, index) => {
      const counts = this.#counts[index];
      const children = this.#kept[link.child];
      if (!counts || !children || (link.mode !== 'soft' && link.mode !== 'cut')) return [];
      return Array.from({ length: Math.ceil(children.size / this.#batch) }, (_, i) => {
        const batch = () => children.slice(i * this.#batch, (i + 1) * this.#batch);
        return this.#settleBatch(link, counts, batch);
      });
    });
    return () => work.splice(0);
  }

  #settleBatch(link: ResolvedLink, counts: LinkCounts, batch: () => RowKey[]): Work {
    if (link.mode === 'cut') {
      return once(
        () => this.#reader.filled(link, batch()),
        ({ length }) => {
          counts.filled += length;
          counts.emptied += length;
        },
      );
    }
    const parents = this.#parentOf(link);
    return once(
      () => this.#reader.linkEnds(link, batch()),
      (ends) => {
        counts.filled += ends.size;
        for (const found of ends.values()) if (!staysFilled(found, parents)) counts.emptied += 1;
      },
    );
  }

  #parentOf(link: ResolvedLink): KeptRows {
    const kept = this.#kept[link.parent];
    if (!kept) throw new Error('a link points at a table that is not in the graph');
    return kept;
  }

  #add(table: number, keys: readonly RowKey[], state: number, link: number | null): void {
    const kept = this.#kept[table];
    if (!kept) throw new Error('a row belongs to a table that is not in the graph');
    const counts = link === null ? undefined : this.#counts[link];
    const { rows, keys: budget } = this.#options.limits;
    for (const key of keys) {
      if (!kept.add(key, state)) continue;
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

const needsParent = ({ mode }: ResolvedLink): boolean => mode === 'follow' || mode === 'required';

/** A question with one answer. */
const once = <T>(ask: () => Promise<T>, count: (answer: T) => void): Work =>
  async function* () {
    const answer = await ask();
    yield () => {
      count(answer);
    };
  };

/** A link over a period can point at several rows, and needs all of them. */
export const staysFilled = (ends: readonly RowKey[], parents: KeptRows): boolean =>
  ends.length > 0 && ends.every((key) => parents.keys.has(key));
