import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { chooseRows, resolveModes, SliceTooLargeError } from '../src/slice/index.ts';
import type {
  LinkMode,
  ResolvedLink,
  FoundRows,
  RowKey,
  RowReader,
  Slice,
  SliceGraph,
  SliceLink,
  SliceLimits,
  SliceTable,
} from '../src/slice/index.ts';

/** Tables of rows 0, 1, 2 …, and for each link what every child row points at. */
interface World {
  sizes: number[];
  links: (SliceLink & { ends: number[][] })[];
}

const LIMITS: SliceLimits = { rows: 1e6, keys: 1e6, wholeTable: 3 };
const key = (row: number): RowKey => [String(row)];
const row = (one: RowKey) => Number(one[0]);

const link = (
  child: number,
  parent: number,
  ends: (number | null)[],
  more?: Partial<SliceLink>,
) => ({
  child,
  parent,
  childColumns: [`to_${parent}`],
  parentColumns: ['id'],
  nullable: ends.includes(null),
  enforced: true,
  manyParents: false,
  indexed: true,
  onlyWhen: null,
  chosenMode: null,
  broken: null,
  ...more,
  ends: ends.map((end) => (end === null ? [] : [end])),
});

const graphOf = ({ sizes, links }: World): SliceGraph =>
  resolveModes(
    sizes.map((_, i): SliceTable => ({
      schema: 's',
      name: `t${i}`,
      keyKind: 'number',
      keyWidth: 1,
      hasRows: true,
      rows: sizes[i] ?? 0,
    })),
    links,
    0,
  );

/** How the fake source answers: several questions at once, each after its own delay. */
interface Answering {
  lanes: number;
  /** Rows say which parent they point at, where nothing else is needed to know it. */
  tell: boolean;
  /** And where they do, the children of many parents come in one read of the whole table. */
  whole: boolean;
  /** Decides the delays. */
  seed: number;
}

const SIMPLE: Answering = { lanes: 1, tell: false, whole: false, seed: 0 };

class FakeReader implements RowReader {
  readonly asked: string[] = [];
  readonly lanes: number;
  readonly #world: World;
  readonly #roots: number[];
  readonly #tell: boolean;
  readonly #whole: boolean;
  #random: number;
  constructor(world: World, roots: number[], { lanes, tell, whole, seed }: Answering) {
    this.#world = world;
    this.#roots = roots;
    this.lanes = lanes;
    this.#tell = tell;
    this.#whole = whole;
    this.#random = seed;
  }
  readsWhole(link: ResolvedLink) {
    return this.#whole && this.tellsParent(link);
  }
  tellsParent({ manyParents, onlyWhen }: ResolvedLink) {
    return this.#tell && !manyParents && onlyWhen === null;
  }
  /** Lets other answers go first, a different number of times each time. */
  async #wait() {
    this.#random = (Math.imul(this.#random, 1103515245) + 12345) >>> 0;
    for (let i = this.#random % 16; i > 0; i -= 1) await Promise.resolve();
  }
  #told(rows: RowKey[], along: readonly ResolvedLink[]): FoundRows {
    return {
      keys: rows,
      parents: along.map((one) => {
        const ends = this.#ends(one);
        return rows.flatMap((child) => (ends[row(child)] ?? []).map(key));
      }),
    };
  }
  #ends({ child, childColumns, parent }: ResolvedLink): number[][] {
    const found = this.#world.links.find(
      (l) => l.child === child && l.parent === parent && l.childColumns[0] === childColumns[0],
    );
    return found?.ends ?? [];
  }
  async *#chunks<T>(all: T[]) {
    for (let i = 0; i < all.length; i += 2) {
      await this.#wait();
      yield all.slice(i, i + 2);
    }
  }
  async *#found(rows: RowKey[], along: readonly ResolvedLink[]) {
    for await (const chunk of this.#chunks(rows)) yield this.#told(chunk, along);
  }
  chooseRoots(_table: number, along: readonly ResolvedLink[]) {
    return this.#found(this.#roots.map(key), along);
  }
  wholeTable(table: number, most: number) {
    const size = this.#world.sizes[table] ?? 0;
    return Promise.resolve(size > most ? null : Array.from({ length: size }, (_, i) => key(i)));
  }
  async parentsOf(one: ResolvedLink, children: readonly RowKey[]) {
    this.asked.push(`parents of ${one.child} in ${one.parent}`);
    const ends = this.#ends(one);
    await this.#wait();
    return children.flatMap((child) => (ends[row(child)] ?? []).map(key));
  }
  childrenOf(one: ResolvedLink, parents: readonly RowKey[], along: readonly ResolvedLink[]) {
    if (!one.indexed) this.asked.push(`search of ${one.child} for ${one.parent}`);
    const wanted = new Set(parents.map(row));
    const ends = this.#ends(one);
    const rows = ends.flatMap((to, child) =>
      to.some((end) => wanted.has(end)) ? [key(child)] : [],
    );
    return this.#found(rows, along);
  }
  allPairs(one: ResolvedLink) {
    this.asked.push(`scan of ${one.child} for ${one.parent}`);
    const pairs = this.#ends(one).flatMap((to, child) =>
      to.map((end): [RowKey, RowKey] => [key(child), key(end)]),
    );
    return this.#chunks(pairs);
  }
  async filled(one: ResolvedLink, children: readonly RowKey[]) {
    return [...(await this.linkEnds(one, children)).keys()];
  }
  linkEnds(one: ResolvedLink, children: readonly RowKey[]) {
    const ends = this.#ends(one);
    const found = children.map((child) => (ends[row(child)] ?? []).map(key));
    return Promise.resolve(
      new Map(found.map((to, i) => [i, to] as const).filter(([, to]) => to.length > 0)),
    );
  }
}

const rowsOf = ({ kept }: Slice) =>
  kept.map((rows) =>
    rows
      .slice(0, rows.size)
      .map(row)
      .sort((a, b) => a - b),
  );

async function walk(
  world: World,
  roots: number[],
  batch = 3,
  limits = LIMITS,
  fewParents = 2,
  answering = SIMPLE,
) {
  const graph = graphOf(world);
  const reader = new FakeReader(world, roots, answering);
  const slice = await chooseRows(graph, reader, {
    limits,
    alwaysInclude: [],
    hashSeed: 7,
    batch,
    fewParents,
  });
  return { graph, slice, rows: rowsOf(slice), asked: reader.asked };
}

/** The definition of a slice, applied without any cleverness until nothing changes. */
function slowly({ sizes, links }: World, graph: SliceGraph, roots: number[]): number[][] {
  const kept = sizes.map(() => new Set<number>());
  const owned = sizes.map(() => new Set<number>());
  for (const one of roots) {
    kept[0]?.add(one);
    owned[0]?.add(one);
  }
  for (const [table, size] of sizes.entries()) {
    if (graph.connected[table] || size > LIMITS.wholeTable) continue;
    for (let i = 0; i < size; i += 1) kept[table]?.add(i);
  }
  const count = () => [...kept, ...owned].reduce((sum, set) => sum + set.size, 0);
  for (let before = -1; before !== count();) {
    before = count();
    for (const [index, { child, parent, ends }] of links.entries()) {
      const mode = graph.links[index]?.mode;
      if (mode !== 'follow' && mode !== 'required') continue;
      for (const [from, to] of ends.entries()) {
        if (mode === 'follow' && to.some((end) => owned[parent]?.has(end))) {
          kept[child]?.add(from);
          owned[child]?.add(from);
        }
        if (kept[child]?.has(from)) for (const end of to) kept[parent]?.add(end);
      }
    }
  }
  return kept.map((set) => [...set].sort((a, b) => a - b));
}

const world: fc.Arbitrary<World> = fc
  .array(fc.integer({ min: 0, max: 8 }), { minLength: 1, maxLength: 7 })
  .chain((sizes) => {
    const table = fc.nat({ max: sizes.length - 1 });
    const oneLink = fc.record({
      child: table,
      parent: table,
      nullable: fc.boolean(),
      indexed: fc.boolean(),
      manyParents: fc.boolean(),
      conditional: fc.boolean(),
      chosenMode: fc.option(fc.constantFrom<LinkMode>('follow', 'required', 'soft', 'cut'), {
        freq: 4,
      }),
      picks: fc.array(fc.nat(), { minLength: 24, maxLength: 24 }),
    });
    return fc.array(oneLink, { maxLength: 12 }).map((drafts) => ({
      sizes,
      links: drafts.map(({ picks, conditional, ...draft }, index) => {
        const parents = sizes[draft.parent] ?? 0;
        const mayBeEmpty = draft.nullable || conditional || parents === 0;
        const ends = Array.from({ length: sizes[draft.child] ?? 0 }, (_, i) => {
          const pick = (n: number) => picks[(i * 3 + n) % 24] ?? 0;
          if (parents === 0 || (mayBeEmpty && pick(0) % 3 === 0)) return [];
          const end = pick(1) % parents;
          return draft.manyParents ? [...new Set([end, pick(2) % parents])] : [end];
        });
        return {
          ...draft,
          childColumns: [`c${index}`],
          parentColumns: ['id'],
          onlyWhen: conditional ? { column: 'type', equals: 'x' } : null,
          broken: null,
          enforced: true,
          ends,
        };
      }),
    }));
  });

describe('choosing rows', () => {
  it('keeps exactly the rows that some path leads to, in any order of work', async () => {
    const answering = fc.record({
      lanes: fc.integer({ min: 1, max: 4 }),
      tell: fc.boolean(),
      whole: fc.boolean(),
      seed: fc.nat(),
    });
    const cases = fc.tuple(
      world,
      fc.array(fc.nat({ max: 7 })),
      fc.integer({ min: 1, max: 4 }),
      answering,
    );
    await fc.assert(
      fc.property(cases, async ([one, picked, batch, how]) => {
        const roots = [...new Set(picked)].filter((root) => root < (one.sizes[0] ?? 0));
        const { graph, rows } = await walk(one, roots, batch, LIMITS, 2, how);
        expect(rows).toEqual(slowly(one, graph, roots));

        const turned = { ...one, links: one.links.toReversed() };
        expect((await walk(turned, roots.toReversed(), 4)).rows).toEqual(rows);
      }),
      { numRuns: 500 },
    );
  });

  it('keeps rows in the same order and counts the same, however long each answer takes', async () => {
    const cases = fc.tuple(
      world,
      fc.integer({ min: 1, max: 4 }),
      fc.nat(),
      fc.nat(),
      fc.boolean(),
      fc.boolean(),
    );
    await fc.assert(
      fc.property(cases, async ([one, batch, first, second, tell, whole]) => {
        const roots = [0, 1, 3].filter((root) => root < (one.sizes[0] ?? 0));
        const run = async (seed: number, lanes: number) => {
          const how = { lanes, tell, whole, seed };
          const { slice } = await walk(one, roots, batch, LIMITS, 2, how);
          return { order: slice.kept.map((kept) => kept.slice(0, kept.size)), links: slice.links };
        };
        expect(await run(second, 3)).toEqual(await run(first, 3));
        expect(await run(second, 1)).toEqual(await run(first, 3));
      }),
      { numRuns: 300 },
    );
  });

  it('never leaves a link that points nowhere', async () => {
    await fc.assert(
      fc.property(world, async (one) => {
        const { graph, slice, rows } = await walk(
          one,
          [0, 2].filter((r) => r < (one.sizes[0] ?? 0)),
        );
        for (const [index, { child, parent, ends }] of one.links.entries()) {
          const kept = (rows[child] ?? [])
            .map((from) => ends[from] ?? [])
            .filter((to) => to.length);
          const broken = kept.filter(
            (to) => !to.every((end) => rows[parent]?.includes(end)),
          ).length;
          const mode = graph.links[index]?.mode;
          if (mode === 'follow' || mode === 'required') expect(broken).toBe(0);
          else {
            const { filled, emptied } = slice.links[index] ?? {};
            expect(filled).toBe(kept.length);
            expect(emptied).toBe(mode === 'cut' ? kept.length : broken);
          }
        }
      }),
      { numRuns: 500 },
    );
  });

  it('only adds rows when the share grows (BR-25), and none for a soft link (BR-22)', async () => {
    await fc.assert(
      fc.property(world, async (one) => {
        const all = Array.from({ length: one.sizes[0] ?? 0 }, (_, i) => i);
        const { graph, rows: small } = await walk(one, all.slice(0, 2));
        const { rows: large } = await walk(one, all.slice(0, 5));
        for (const [table, rows] of small.entries()) {
          expect(large[table]).toEqual(expect.arrayContaining(rows));
        }

        // The same links, with nothing in those that are only kept if present.
        const links = one.links.map((l, i) => {
          const mode = graph.links[i]?.mode;
          return mode === 'soft' || mode === 'cut' ? { ...l, ends: l.ends.map(() => []) } : l;
        });
        expect((await walk({ ...one, links }, all.slice(0, 2))).rows).toEqual(small);
      }),
      { numRuns: 300 },
    );
  });

  it('reads the product of an order line together with the line', async () => {
    const shop = {
      sizes: [2, 2, 4, 9],
      links: [link(1, 0, [0, 1]), link(2, 1, [0, 0, 1, 1]), link(2, 3, [5, 6, 5, 7])],
    };
    const how = { lanes: 2, tell: true, whole: false, seed: 1 };
    const { rows, asked } = await walk(shop, [0], 3, LIMITS, 2, how);
    expect(rows).toEqual([[0], [0], [0, 1], [5, 6]]);
    expect(asked).toEqual([]);
  });

  it('takes the product of an order line, not its other lines', async () => {
    // customers, orders, lines, products
    const shop = {
      sizes: [2, 2, 4, 9],
      links: [link(1, 0, [0, 1]), link(2, 1, [0, 0, 1, 1]), link(2, 3, [5, 6, 5, 7])],
    };
    const { rows, slice, asked } = await walk(shop, [0]);
    expect(rows).toEqual([[0], [0], [0, 1], [5, 6]]);
    expect(slice.links.map(({ added }) => added)).toEqual([1, 2, 2]);
    // Orders were found through their customer, so nobody asks for it again.
    expect(asked).toEqual(['parents of 2 in 3']);
  });

  it('takes a small table without a path whole, and a large one not at all', async () => {
    const { rows, slice } = await walk({ sizes: [1, 3, 4], links: [] }, [0]);
    expect(rows).toEqual([[0], [0, 1, 2], []]);
    expect(slice.takenWhole).toEqual([false, true, false]);
  });

  it('takes only what is needed from a small table that others point at (BR-24)', async () => {
    // 1 belongs to the root and needs rows of 2, which needs 3. Nothing leads to 4.
    const links = [link(1, 0, [0]), link(1, 2, [1]), link(2, 3, [0, 1, 2])];
    const { rows } = await walk({ sizes: [1, 1, 3, 3, 3], links }, [0]);
    expect(rows).toEqual([[0], [0], [1], [1], [0, 1, 2]]);
  });

  it('reads a table without an index once, after everything that could add a parent', async () => {
    const scan = { indexed: false };
    const chain = {
      sizes: [2, 3, 3, 4],
      links: [
        link(3, 2, [0, 1, 2, 2], scan),
        link(2, 1, [0, 1, 2], scan),
        link(1, 0, [0, 0, 1], scan),
      ],
    };
    const { rows, asked } = await walk(chain, [0], 1, LIMITS, 1);
    expect(rows).toEqual([[0], [0, 1], [0, 1], [0, 1]]);
    // One owned customer is few enough to pass; two of each are too many here.
    expect(asked).toEqual(['search of 1 for 0', 'scan of 2 for 1', 'scan of 3 for 2']);
  });

  it('scans again when a table without an index points to itself', async () => {
    // Each row points at the one before, read from the far end.
    const ends = Array.from({ length: 6 }, (_, i) => (i === 5 ? null : i + 1));
    const tree = {
      sizes: [6],
      links: [link(0, 0, ends, { indexed: false, chosenMode: 'follow' })],
    };
    const { rows } = await walk(tree, [5]);
    expect(rows).toEqual([[0, 1, 2, 3, 4, 5]]);
  });

  it('stops over a limit, and names the link that added most', async () => {
    const big = {
      sizes: [1, 50, 50],
      links: [link(1, 0, Array<number>(50).fill(0)), link(2, 0, [0, 0])],
    };
    const error = (limits: Partial<SliceLimits>) =>
      walk(big, [0], 3, { ...LIMITS, ...limits }).catch((e: unknown) => e);
    const rows = await error({ rows: 20 });
    expect(rows).toBeInstanceOf(SliceTooLargeError);
    expect(rows).toMatchObject({ limit: 'rows', most: 20, link: 0 });
    expect(await error({ keys: 10 })).toMatchObject({ limit: 'keys', most: 10 });
    await expect(walk(big, [0], 3, { ...LIMITS, rows: 53 })).resolves.toBeDefined();
  });
});
