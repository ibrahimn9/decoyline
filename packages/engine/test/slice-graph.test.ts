import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { resolveModes } from '../src/slice/index.ts';
import type { SliceLink, SliceTable } from '../src/slice/index.ts';

interface Shape {
  /** `child.column -> parent`; `?` after the column: it can be empty. */
  links: string[];
  change?: Record<string, Partial<SliceLink>>;
}

/** The modes by `child.column`, with the first table named as the root. */
function modesOf({ links: texts, change = {} }: Shape, root: string) {
  const names: string[] = [root];
  const at = (name: string) => {
    if (!names.includes(name)) names.push(name);
    return names.indexOf(name);
  };
  const links = texts.map((text): SliceLink => {
    const [, child = '', column = '', empty, parent = ''] =
      /^(\w+)\.(\w+)(\??) -> (\w+)$/.exec(text) ?? [];
    return {
      child: at(child),
      parent: at(parent),
      childColumns: [column],
      parentColumns: ['id'],
      nullable: empty === '?',
      enforced: true,
      manyParents: false,
      indexed: true,
      onlyWhen: null,
      chosenMode: null,
      broken: null,
      ...change[`${child}.${column}`],
    };
  });
  const tables = names.map((name): SliceTable => ({
    schema: 'public',
    name,
    keyKind: 'number',
    keyWidth: 1,
    hasRows: true,
    rows: 0,
  }));
  const graph = resolveModes(tables, links, 0);
  return {
    modes: Object.fromEntries(
      graph.links.map((l) => [`${names[l.child] ?? ''}.${l.childColumns[0] ?? ''}`, l.mode]),
    ),
    reached: names.filter((_, i) => graph.reached[i]).sort(),
    loops: graph.mandatoryLoops.map((loop) => loop.map((i) => names[i])),
  };
}

const SHOP = [
  'orders.customer_id -> customers',
  'lines.order_id -> orders',
  'lines.product_id -> products',
];

describe('the mode of each link (LLD 3 §1)', () => {
  it('gives each table one owner, and products none', () => {
    expect(modesOf({ links: SHOP }, 'customers')).toEqual({
      modes: {
        'orders.customer_id': 'follow',
        'lines.order_id': 'follow',
        'lines.product_id': 'required',
      },
      reached: ['customers', 'lines', 'orders'],
      loops: [],
    });
  });

  it('follows addresses of a customer, and settles the default address later', () => {
    const links = ['addresses.customer_id -> customers', 'customers.default_id? -> addresses'];
    expect(modesOf({ links }, 'customers').modes).toEqual({
      'addresses.customer_id': 'follow',
      'customers.default_id': 'soft',
    });
  });

  it('follows the main owner even if that link can be empty and is in a loop (ADR-019)', () => {
    const links = ['addresses.customer_id? -> customers', 'customers.default_id? -> addresses'];
    expect(modesOf({ links }, 'customers').modes).toEqual({
      'addresses.customer_id': 'follow',
      'customers.default_id': 'soft',
    });
  });

  it('never follows a table to itself, nor back into the root', () => {
    const links = [
      'people.manager_id? -> people',
      'people.team_id -> teams',
      'teams.lead? -> people',
    ];
    expect(modesOf({ links }, 'people').modes).toEqual({
      'people.manager_id': 'soft',
      'people.team_id': 'required',
      'teams.lead': 'follow',
    });
  });

  it('makes links of overlapping loops soft (prototype 4)', () => {
    const links = [
      'kid.root_id -> root',
      'root.fav? -> kid',
      'kid.a_id? -> a',
      'a.b_id? -> b',
      'b.c_id? -> c',
      'b.shared_id? -> shared',
      'c.a_id? -> a',
      'c.e_id? -> e',
      'e.b_id? -> b',
      'e.boss? -> e',
    ];
    expect(modesOf({ links }, 'root').modes).toEqual({
      'kid.root_id': 'follow',
      'root.fav': 'soft',
      'kid.a_id': 'required',
      'a.b_id': 'soft',
      'b.c_id': 'soft',
      'b.shared_id': 'required',
      'c.a_id': 'soft',
      'c.e_id': 'soft',
      'e.b_id': 'soft',
      'e.boss': 'soft',
    });
  });

  it('requires all of a mandatory loop, and names it', () => {
    const links = ['a.b_id -> b', 'b.a_id -> a', 'a.self -> a', 'x.y -> a', 'kid.r -> root'];
    const { modes, loops } = modesOf({ links }, 'root');
    expect(modes).toMatchObject({
      'a.b_id': 'required',
      'b.a_id': 'required',
      'a.self': 'required',
    });
    expect(loops).toEqual([['a', 'b']]);
  });

  it('prefers a link that is never empty, then the alphabet', () => {
    const modes = (links: string[]) => modesOf({ links }, 'users').modes;
    expect(modes(['orders.buyer? -> users', 'orders.seller -> users'])).toEqual({
      'orders.buyer': 'required',
      'orders.seller': 'follow',
    });
    expect(modes(['orders.seller -> users', 'orders.buyer -> users'])).toEqual({
      'orders.buyer': 'follow',
      'orders.seller': 'required',
    });
  });

  it('follows every conditional link, since each brings other rows (FR-SLC-05)', () => {
    const order = { onlyWhen: { column: 'type', equals: 'Order' } };
    const product = { onlyWhen: { column: 'type', equals: 'Product' } };
    const links = [...SHOP, 'comments.order_id -> orders', 'comments.product_id -> products'];
    const change = { 'comments.order_id': order, 'comments.product_id': product };
    expect(modesOf({ links, change }, 'customers').modes).toMatchObject({
      'comments.order_id': 'follow',
      // No product is owned, so nothing can follow one.
      'comments.product_id': 'required',
    });
  });

  it('obeys the reviewer, who can also open a new path', () => {
    const change = {
      'lines.product_id': { chosenMode: 'follow' as const },
      'lines.order_id': { chosenMode: 'required' as const },
      'orders.customer_id': { chosenMode: 'cut' as const },
    };
    expect(modesOf({ links: SHOP, change }, 'customers')).toMatchObject({
      modes: {
        'orders.customer_id': 'cut',
        'lines.order_id': 'required',
        'lines.product_id': 'follow',
      },
      reached: ['customers'],
    });
    expect(modesOf({ links: SHOP, change }, 'products').reached).toEqual(['lines', 'products']);
  });

  it('lets the chosen link be the only owner on its level', () => {
    const links = ['orders.buyer -> users', 'orders.seller -> users'];
    const change = { 'orders.seller': { chosenMode: 'follow' as const } };
    expect(modesOf({ links, change }, 'users').modes).toEqual({
      'orders.buyer': 'required',
      'orders.seller': 'follow',
    });
  });

  it('cuts what cannot work, whatever was chosen, and that opens a loop', () => {
    const links = ['a.b_id? -> b', 'b.a_id? -> a'];
    const change = { 'a.b_id': { broken: 'left out', chosenMode: 'follow' as const } };
    expect(modesOf({ links, change }, 'root').modes).toEqual({
      'a.b_id': 'cut',
      'b.a_id': 'required',
    });
  });

  it('does not depend on the order in which tables and links were read', async () => {
    const name = fc.constantFrom('a', 'b', 'c', 'd', 'e');
    const link = fc
      .tuple(name, fc.constantFrom('x', 'y', 'z'), fc.constantFrom('', '?'), name)
      .map(([child, column, empty, parent]) => `${child}.${column}${empty} -> ${parent}`);
    const links = fc.uniqueArray(link, { selector: (text) => text.slice(0, 3), maxLength: 12 });
    const twoOrders = links.chain((all) =>
      fc.tuple(
        fc.constant(all),
        fc.shuffledSubarray(all, { minLength: all.length, maxLength: all.length }),
      ),
    );
    await fc.assert(
      fc.property(twoOrders, ([one, other]) => {
        const [first, second] = [one, other].map((order) => modesOf({ links: order }, 'a'));
        expect(second?.modes).toEqual(first?.modes);
        expect(second?.reached).toEqual(first?.reached);
      }),
    );
  });

  it('can take a very long chain of tables', () => {
    const links = Array.from({ length: 3000 }, (_, i) => `t${i + 1}.up -> t${i}`);
    const { reached } = modesOf({ links }, 't0');
    expect(reached).toHaveLength(3001);
  });
});
