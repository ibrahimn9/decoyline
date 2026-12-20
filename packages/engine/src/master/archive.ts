import type { LeftOut, LeftOutObject, SchemaObjects } from '../structure/index.ts';

/** One line of `pg_restore --list`. */
export interface ArchiveEntry {
  id: number;
  kind: string;
  catalog: string;
  oid: number;
  /** Schema, name and owner, as written. */
  rest: string;
}

/**
 * The kinds a copy may have (LLD 5 §1), each with the catalog its number belongs to. That number
 * tells `SEQUENCE OWNED BY` from a sequence in a schema called `OWNED BY`. A kind that isn't here,
 * such as one from a future PostgreSQL, is left out.
 */
const ALLOWED: Readonly<Record<string, [number: number, catalog: string]>> = {
  AGGREGATE: [1255, 'pg_proc'],
  CAST: [2605, 'pg_cast'],
  'CHECK CONSTRAINT': [2606, 'pg_constraint'],
  COLLATION: [3456, 'pg_collation'],
  CONSTRAINT: [2606, 'pg_constraint'],
  DEFAULT: [2604, 'pg_attrdef'],
  DOMAIN: [1247, 'pg_type'],
  EXTENSION: [3079, 'pg_extension'],
  'FK CONSTRAINT': [2606, 'pg_constraint'],
  FUNCTION: [1255, 'pg_proc'],
  INDEX: [1259, 'pg_class'],
  'INDEX ATTACH': [0, ''],
  'MATERIALIZED VIEW': [1259, 'pg_class'],
  OPERATOR: [2617, 'pg_operator'],
  POLICY: [3256, 'pg_policy'],
  PROCEDURE: [1255, 'pg_proc'],
  'ROW SECURITY': [0, 'pg_class'],
  RULE: [2618, 'pg_rewrite'],
  SCHEMA: [2615, 'pg_namespace'],
  SEQUENCE: [1259, 'pg_class'],
  'SEQUENCE OWNED BY': [0, ''],
  STATISTICS: [3381, 'pg_statistic_ext'],
  TABLE: [1259, 'pg_class'],
  'TABLE ATTACH': [0, ''],
  TRIGGER: [2620, 'pg_trigger'],
  TYPE: [1247, 'pg_type'],
  VIEW: [1259, 'pg_class'],
};
/** Never in a copy, and already in the lists that come from the catalogs. */
const REFUSED = [
  'ACCESS METHOD',
  'CONVERSION',
  'DEFAULT ACL',
  'EVENT TRIGGER',
  'FOREIGN DATA WRAPPER',
  'FOREIGN TABLE',
  'OPERATOR CLASS',
  'OPERATOR FAMILY',
  'PROCEDURAL LANGUAGE',
  'PUBLICATION',
  'SERVER',
  'SUBSCRIPTION',
  'TEXT SEARCH CONFIGURATION',
  'TEXT SEARCH DICTIONARY',
  'TEXT SEARCH PARSER',
  'TEXT SEARCH TEMPLATE',
  'TRANSFORM',
  'USER MAPPING',
];
/** The longest first. */
const KINDS = Object.entries(ALLOWED).sort(([a], [b]) => b.length - a.length);

/** Splits the list in what may be in a copy and what is left out. */
export function chooseEntries(
  list: string,
  leftOut: Pick<LeftOut, 'isRemoved'>,
  names: SchemaObjects['names'],
): { ids: number[]; refused: LeftOutObject[] } {
  const ids: number[] = [];
  const refused: LeftOutObject[] = [];
  for (const line of list.split('\n')) {
    if (line === '' || line.startsWith(';')) continue;
    const [, id, number, oid, what] = /^(\d+); (\d+) (\d+) (.+)$/.exec(line) ?? [];
    if (id === undefined || what === undefined) {
      throw new Error('pg_restore listed an object in a way we don’t know');
    }
    const kind = KINDS.find(
      ([name, [expected]]) => Number(number) === expected && what.startsWith(`${name} `),
    );
    if (!kind) {
      if (REFUSED.some((name) => what.startsWith(`${name} `))) continue;
      refused.push({ kind: 'object', name: what, reason: 'copies can’t have this kind of object' });
      continue;
    }
    const [, [, catalog]] = kind;
    if (catalog !== '' && leftOut.isRemoved(catalog, Number(oid))) continue;
    // Two catalogs agree that this exists. If ours doesn't, we have judged another object.
    if (catalog !== '' && !names.has(`${catalog} ${Number(oid)} 0`)) {
      refused.push({ kind: 'object', name: what, reason: 'the source doesn’t list it' });
      continue;
    }
    ids.push(Number(id));
  }
  return { ids, refused };
}
