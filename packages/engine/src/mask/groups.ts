/** Two columns whose values must stay equal, as ids of the caller. */
export interface ColumnPair {
  child: string;
  parent: string;
}

/**
 * Columns joined by links, directly or through others, change together (LLD 4 §2). The answer
 * gives each column its group, named after a column that points at no other, so that a new table
 * pointing at `customers.id` doesn't change the fakes of everyone else.
 */
export function groupColumns(pairs: readonly ColumnPair[]): ReadonlyMap<string, KeyGroup> {
  const neighbours = new Map<string, string[]>();
  const children = new Set<string>();
  for (const { child, parent } of pairs) {
    if (child !== parent) children.add(child);
    neighbours.set(child, [...(neighbours.get(child) ?? []), parent]);
    neighbours.set(parent, [...(neighbours.get(parent) ?? []), child]);
  }
  const groups = new Map<string, KeyGroup>();
  for (const start of neighbours.keys()) {
    if (groups.has(start)) continue;
    const members = new Set([start]);
    for (const member of members) {
      for (const next of neighbours.get(member) ?? []) members.add(next);
    }
    const sorted = [...members].sort();
    const name = sorted.find((member) => !children.has(member)) ?? sorted[0] ?? start;
    const group = { name, members: sorted };
    for (const member of members) groups.set(member, group);
  }
  return groups;
}

export interface KeyGroup {
  name: string;
  members: readonly string[];
}
