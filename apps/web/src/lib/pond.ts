export interface Floating {
  /** How old its data is, in days. */
  age: number;
  /** From fresh, 0, to its expiry, 1. */
  used: number;
}

/** Percent from the left, for the middle of a duck. */
const RIGHT = 91;
const LEFT = 7;

/**
 * Where the ducks float, the freshest first: newer is further right. Copies of one refresh have
 * the same age, so ducks also keep `gap` percent apart, and closer when they are too many.
 */
export function places(ducks: readonly Floating[], days: number, gap: number): number[] {
  const oldest = Math.max(days, ...ducks.map(({ age }) => age));
  const room = Math.min(gap, ducks.length > 1 ? (RIGHT - LEFT) / (ducks.length - 1) : gap);
  const wanted = ducks.map(({ age }) => RIGHT - (age / oldest) * (RIGHT - LEFT));
  // From the left: each one must leave room for those that are older than it.
  const at: number[] = [];
  for (const [i, place] of wanted.entries()) {
    const older = ducks.length - 1 - i;
    const before = at[i - 1];
    const most = before === undefined ? RIGHT : before - room;
    at.push(Math.max(Math.min(place, most), LEFT + older * room));
  }
  return at;
}

/** How deep a duck lies, in percent of its height: it goes under at its expiry. */
export const depth = ({ used }: Floating): number => 4 + Math.min(Math.max(used, 0), 1) * 62;
