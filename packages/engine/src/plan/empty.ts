import type { Link, Table } from '../structure/index.ts';

type Emptied = Pick<Link, 'childColumns' | 'matchFull'>;

/**
 * The columns of a child row that become empty when a link can't point anywhere (BR-22). Null: it
 * can't be emptied. One column is enough, except with MATCH FULL, where all of them must be.
 * `others` are the links of the same table: a column they share can drag theirs along.
 */
export function columnsToEmpty(
  link: Emptied,
  table: Pick<Table, 'columns' | 'keyColumns' | 'partitionColumns'>,
  others: readonly Emptied[],
): string[] | null {
  const mayBeEmpty = (name: string) => {
    const column = table.columns.find((one) => one.name === name);
    // PostgreSQL computes a generated column itself, so nobody can empty it.
    return column !== undefined && column.nullable && !column.generated;
  };
  const starts = link.matchFull ? [link.childColumns] : link.childColumns.map((name) => [name]);
  const sets = starts
    .map((start) => withCompanions(start, others))
    .filter((set) => set.every(mayBeEmpty));

  const cost = (set: readonly string[]) =>
    set.length +
    // Emptying the tenant of a row would empty its other links too.
    100 *
      others.filter(({ childColumns }) => childColumns.some((name) => set.includes(name))).length +
    10_000 * set.filter((name) => table.partitionColumns.includes(name)).length;
  return sets.reduce<string[] | null>(
    (best, set) => (best === null || cost(set) < cost(best) ? set : best),
    null,
  );
}

/** With MATCH FULL, PostgreSQL refuses a row where only some columns of the link are empty. */
function withCompanions(start: readonly string[], links: readonly Emptied[]): string[] {
  const set = new Set(start);
  for (let size = 0; size !== set.size;) {
    size = set.size;
    for (const { childColumns, matchFull } of links) {
      if (!matchFull || !childColumns.some((name) => set.has(name))) continue;
      for (const name of childColumns) set.add(name);
    }
  }
  return [...set];
}
