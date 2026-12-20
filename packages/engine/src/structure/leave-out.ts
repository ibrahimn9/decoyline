import type { Definition } from './definitions.ts';
import { objectKey } from './objects.ts';
import type { ObjectId, Relation, SchemaObjects } from './objects.ts';

/** What changes in the text of one table. Names as they are in the source. */
export interface TableChange {
  /** Their type can't be in a copy. */
  columns: Set<string>;
  /** The formula goes and the column stays: empty, where it was computed. */
  defaults: Set<string>;
  checks: Set<string>;
  /** One plain table with all the rows, because a partition can't be created. */
  flat: boolean;
}

export interface LeftOutObject {
  kind: string;
  name: string;
  reason: string;
}

/** Everything of the structure that a copy won't have (BR-14, LLD 2 §5). */
export interface LeftOut {
  isRemoved: (catalog: string, oid: number) => boolean;
  /** By `nameKey`. */
  tables: ReadonlyMap<string, TableChange>;
  /** Tables that can't be created at all, and why. */
  missingTables: ReadonlyMap<string, string>;
  /** The checks that go, by `nameKey` of the domain; `default`: its default goes too. */
  domains: ReadonlyMap<string, { default: boolean; checks: Set<string> }>;
  /** By `nameKey` of the enum: the labels that get a neutral name, in the rows too. */
  labels: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** For the report: names and reasons, never a text. */
  report: LeftOutObject[];
}

export const nameKey = (schema: string, name: string): string => JSON.stringify([schema, name]);

const PARTS_OF_TABLES: ReadonlySet<string> = new Set([
  'pg_attrdef',
  'pg_constraint',
  'pg_policy',
  'pg_rewrite',
  'pg_statistic_ext',
  'pg_trigger',
]);

const isTable = (relation: Relation | undefined): boolean =>
  relation !== undefined && 'rpf'.includes(relation.kind);

const UNDECIDED = 'its text needs a decision';

/**
 * Works out what can't be in a copy: what is never copied, what nobody decided to keep, and
 * everything that needs one of those. `needsDecision` tells which labels of an enum to replace.
 */
export function leaveOut(
  objects: SchemaObjects,
  undecided: readonly Definition[],
  needsDecision: (text: string) => boolean,
): LeftOut {
  const { relations, types, defaults, checks, names } = objects;
  const removed = new Map<string, { reason: string; because: ObjectId | null }>();
  const flat = new Set<number>();
  const strippedDomains = new Set<number>();
  const labels = new Map<string, ReadonlyMap<string, string>>();
  const tables = new Map<string, TableChange>();
  const domains = new Map<string, { default: boolean; checks: Set<string> }>();

  const dependents = new Map<string, { object: ObjectId; mutual: boolean; needs: ObjectId }[]>();
  const keep = (key: string, entry: { object: ObjectId; mutual: boolean; needs: ObjectId }) => {
    const list = dependents.get(key);
    if (list) list.push(entry);
    else dependents.set(key, [entry]);
  };
  for (const { object, needs, mutual } of objects.dependencies) {
    keep(objectKey({ ...needs, column: 0 }), { object, mutual, needs });
    if (mutual) keep(objectKey(object), { object: needs, mutual, needs: object });
  }

  const tableOf = ({ catalog, oid }: ObjectId): number | undefined =>
    catalog === 'pg_constraint'
      ? checks.get(oid)?.relation
      : catalog === 'pg_attrdef'
        ? defaults.get(oid)?.relation
        : undefined;
  const isGone = (relation: number | undefined) =>
    relation !== undefined && removed.has(`pg_class ${relation} 0`);

  const queue: ObjectId[] = [];
  const remove = (object: ObjectId, reason: string, because: ObjectId | null = null) => {
    const relation = object.catalog === 'pg_class' ? relations.get(object.oid) : undefined;
    // Only a table can lose a column. A view or a type that loses one is gone.
    const isColumn = object.column > 0 && isTable(relation);
    const target = isColumn ? object : { ...object, column: 0 };
    const key = objectKey(target);
    if (removed.has(key) || removed.has(objectKey({ ...target, column: 0 }))) return;
    removed.set(key, { reason, because });
    queue.push(target);
    if (target.column === 0 && relation?.root != null && isTable(relation)) flatten(relation.root);
  };
  const flatten = (root: number) => {
    if (flat.has(root)) return;
    flat.add(root);
    for (const [oid, { root: own }] of relations) {
      if (own === root) {
        remove({ catalog: 'pg_class', oid, column: 0 }, 'its rows are in one table in the copy');
      }
    }
  };

  for (const { kind, catalog, oid } of undecided) {
    switch (kind) {
      case 'partition':
        flatten(relations.get(oid)?.root ?? oid);
        break;
      case 'domain':
        strippedDomains.add(oid);
        for (const [check, { type }] of checks) {
          if (type === oid) remove({ catalog: 'pg_constraint', oid: check, column: 0 }, UNDECIDED);
        }
        break;
      case 'enum': {
        const type = types.get(oid);
        const all = objects.labels.get(oid) ?? [];
        const found = all.filter(needsDecision);
        if (type) {
          labels.set(
            nameKey(type.schema, type.name),
            neutralLabels(all, found.length > 0 ? found : all),
          );
        }
        break;
      }
      default:
        remove({ catalog, oid, column: 0 }, UNDECIDED);
    }
  }
  const listed = new Set(objects.unsupported.filter((one) => one.listed).map(objectKey));
  for (const { reason, catalog, oid, column } of objects.unsupported) {
    remove({ catalog, oid, column }, reason);
  }

  for (let object = queue.shift(); object; object = queue.shift()) {
    const cause = names.get(objectKey(object));
    for (const { object: next, mutual, needs } of dependents.get(
      objectKey({ ...object, column: 0 }),
    ) ?? []) {
      // A whole object takes everything with it; a column only what uses that column.
      if (object.column > 0 && needs.column !== object.column) continue;
      if (mutual && isGone(tableOf(object))) continue;
      // The key of a partitioned table is a column of itself. In one plain table it isn't needed.
      if (next.catalog === 'pg_class' && next.oid === object.oid && flat.has(next.oid)) continue;
      // A view is its query, and a composite type its fields: the reason is the same one.
      const isSame =
        (next.catalog === 'pg_class' && object.catalog === 'pg_rewrite') ||
        (next.catalog === 'pg_type' && relations.get(object.oid)?.kind === 'c');
      const own = isSame ? removed.get(objectKey(object))?.reason : undefined;
      const needed = cause ? `the ${cause.kind} ${cause.name}` : 'something of an extension';
      const reason = own ?? `it needs ${needed}`;
      remove(next, reason, object);
    }
  }

  const change = (relation: number): TableChange | undefined => {
    const table = relations.get(relation);
    if (!table || isGone(relation)) return undefined;
    const key = nameKey(table.schema, table.name);
    const found = tables.get(key) ?? {
      columns: new Set(),
      defaults: new Set(),
      checks: new Set(),
      flat: false,
    };
    tables.set(key, found);
    return found;
  };
  const changeDomain = (oid: number) => {
    const type = types.get(oid);
    if (!type) return undefined;
    const key = nameKey(type.schema, type.name);
    const found = domains.get(key) ?? { default: false, checks: new Set() };
    domains.set(key, found);
    return found;
  };

  for (const root of flat) {
    const table = change(root);
    if (table) table.flat = true;
  }
  for (const oid of strippedDomains) {
    const domain = changeDomain(oid);
    if (domain) domain.default = true;
  }
  const missingTables = new Map<string, string>();
  const report: LeftOutObject[] = [];
  for (const [key, { reason, because }] of removed) {
    const [catalog = '', oid = '', column = ''] = key.split(' ');
    const id = Number(oid);
    const relation = relations.get(id);
    if (catalog === 'pg_class' && relation && isTable(relation)) {
      const name = relation.columns[Number(column)];
      if (column === '0' && relation.root === null) {
        missingTables.set(nameKey(relation.schema, relation.name), reason);
      } else if (name !== undefined) change(id)?.columns.add(name);
    }
    if (catalog === 'pg_attrdef') {
      const own = defaults.get(id);
      if (own) change(own.relation)?.defaults.add(own.column);
    }
    if (catalog === 'pg_constraint') {
      const own = checks.get(id);
      if (own && own.relation > 0) change(own.relation)?.checks.add(own.name);
      if (own && own.type > 0) changeDomain(own.type)?.checks.add(own.name);
    }
    const named = names.get(key);
    const worthTelling = ((): boolean => {
      if (listed.has(key)) return false;
      // Part of a table or view that is in the list itself.
      const isPart = because?.catalog === 'pg_class' && because.column === 0;
      if (isPart && PARTS_OF_TABLES.has(catalog)) return false;
      // PostgreSQL's own: the query of a view, and what checks a foreign key.
      if (catalog === 'pg_rewrite' && named?.name.startsWith('"_RETURN" on ')) return false;
      if (catalog === 'pg_trigger' && because?.catalog === 'pg_constraint') return false;
      const check = catalog === 'pg_constraint' ? checks.get(id) : undefined;
      if (check && (relations.get(check.relation)?.root ?? null) !== null) return false;
      // PostgreSQL makes a type for each table, and an index for each key. Nobody wrote those.
      if (catalog === 'pg_type') return types.has(id);
      if (catalog === 'pg_constraint' && strippedDomains.has(checks.get(id)?.type ?? 0))
        return false;
      if (catalog !== 'pg_class') return true;
      if (column !== '0' && isGone(id)) return false;
      if (!relation || relation.root !== null || relation.kind === 'c') return false;
      return !(relation.kind === 'i' && because?.catalog === 'pg_constraint');
    })();
    const formula = catalog === 'pg_attrdef' ? defaults.get(id) : undefined;
    const table = formula && relations.get(formula.relation);
    if (formula && table && worthTelling) {
      report.push({
        kind: formula.generated ? 'formula of the column' : 'default of the column',
        name: `${table.schema}.${table.name}.${formula.column}`,
        reason,
      });
    } else if (named && worthTelling) report.push({ ...named, reason });
  }
  for (const oid of strippedDomains) {
    const named = names.get(`pg_type ${oid} 0`);
    if (named) {
      report.push({ kind: 'default and checks of the type', name: named.name, reason: UNDECIDED });
    }
  }
  for (const { oid, kind } of undecided) {
    const named = kind === 'enum' ? names.get(`pg_type ${oid} 0`) : undefined;
    if (named) report.push({ kind: 'labels of the type', name: named.name, reason: UNDECIDED });
  }
  for (const root of flat) {
    const table = relations.get(root);
    if (!table || isGone(root)) continue;
    report.push({
      kind: 'partitions of the table',
      name: `${table.schema}.${table.name}`,
      reason: 'one of them can’t be in a copy, so all rows are in one table',
    });
  }
  report.sort((a, b) => compare(a.kind, b.kind) || compare(a.name, b.name));

  return {
    isRemoved: (catalog, oid) => removed.has(`${catalog} ${oid} 0`),
    tables,
    missingTables,
    domains,
    labels,
    report,
  };
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The same label always gets the same name, and never the one of another label. */
function neutralLabels(all: readonly string[], found: readonly string[]): Map<string, string> {
  const taken = new Set(all);
  const renamed = new Map<string, string>();
  let number = 1;
  for (const label of found) {
    while (taken.has(`left_out_${number}`)) number += 1;
    const name = `left_out_${number}`;
    taken.add(name);
    renamed.set(label, name);
  }
  return renamed;
}
