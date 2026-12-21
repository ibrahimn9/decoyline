import type { Link, PlanAnswer } from '@decoyline/contracts';

export type PlanResult = NonNullable<PlanAnswer['result']>;
export type PlanTable = PlanResult['tables'][number];

type Name = Pick<PlanTable, 'schema' | 'name'>;
export const tableName = ({ schema, name }: Name) => `${schema}.${name}`;

export interface Branch {
  table: PlanTable;
  /** How far it is indented: under the table it follows. */
  level: number;
}

/**
 * The tables of a plan as the slice walks them: the root, below it what follows it, then what
 * they need, what is taken whole, and what is left empty.
 */
export function branches({ tables, links }: PlanResult): Branch[] {
  const byName = new Map(tables.map((table) => [tableName(table), table]));
  const placed = new Set<string>();
  const result: Branch[] = [];
  const place = (table: PlanTable, level: number) => {
    const name = tableName(table);
    if (placed.has(name)) return;
    placed.add(name);
    result.push({ table, level });
    const children = links
      .filter((link) => link.mode === 'follow' && tableName(link.parent) === name)
      .map((link) => byName.get(tableName(link.child)))
      .filter((child) => child !== undefined && child.reason === 'follows');
    for (const child of children) if (child) place(child, level + 1);
  };
  const order: PlanTable['reason'][] = ['root', 'follows', 'needed', 'whole'];
  for (const reason of order) {
    for (const table of tables) if (table.reason === reason) place(table, 0);
  }
  for (const table of tables) place(table, 0);
  return result;
}

/** How the last plan walked a link. */
export const walked = (result: PlanResult, link: Link) =>
  result.links.find(
    ({ child, parent, child_columns: columns }) =>
      tableName(child) === link.child &&
      tableName(parent) === link.parent &&
      columns.join() === link.child_columns.join(),
  );

/** `crm.orders.customer_id` to `customer_id`: the table is the one the row stands for. */
function linkColumn(name: string): string {
  const own = name.replace(/ to .*$/, '');
  return /\((.*)\)$/.exec(own)?.[1] ?? own.slice(own.lastIndexOf('.') + 1);
}

export function why({ reason, through }: PlanTable): string {
  switch (reason) {
    case 'root':
      return 'You choose these';
    case 'follows':
      return `Follows ${through.map(linkColumn).slice(0, 2).join(' and ') || 'the rows above'}`;
    case 'needed':
      return `Needed by ${through.slice(0, 2).join(' and ') || 'other rows'}`;
    case 'whole':
      return 'Small shared table, taken whole';
    case 'not_copied':
      return 'Can’t be copied';
    default:
      return 'Empty: nothing in the slice points to it';
  }
}
