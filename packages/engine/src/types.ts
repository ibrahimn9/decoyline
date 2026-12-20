/** What a column's values look like to the detectors and the masks. */
export type Family =
  | 'text'
  | 'integer'
  | 'number'
  | 'boolean'
  | 'date'
  | 'time'
  | 'uuid'
  | 'json'
  | 'network'
  | 'binary'
  | 'geometry'
  | 'enum'
  | 'document'
  | 'other';

export interface ColumnType {
  family: Family;
  /** PostgreSQL's own name of the plain type inside arrays, ranges and domains: `varchar`. */
  base: string;
  /** Its length or precision, as PostgreSQL stores it (`atttypmod`); -1 for none. */
  modifier: number;
  array: boolean;
  range: boolean;
  /** Several ranges in one value. */
  multirange?: true;
  /** Why the column can only be left out, if so (BR-10, LLD 4 §5). */
  problem: string | null;
}

/**
 * The built-in types we know how to print, search and mask. It is an allow list: a type that
 * isn't here, such as one from a future PostgreSQL, is "unknown" and its column stays out.
 */
const BUILT_IN: Readonly<Record<string, Family>> = {
  text: 'text',
  varchar: 'text',
  bpchar: 'text',
  name: 'text',
  char: 'text',
  int2: 'integer',
  int4: 'integer',
  int8: 'integer',
  oid: 'integer',
  numeric: 'number',
  float4: 'number',
  float8: 'number',
  money: 'number',
  bool: 'boolean',
  date: 'date',
  timestamp: 'date',
  timestamptz: 'date',
  time: 'time',
  timetz: 'time',
  interval: 'time',
  uuid: 'uuid',
  json: 'json',
  jsonb: 'json',
  inet: 'network',
  cidr: 'network',
  macaddr: 'network',
  macaddr8: 'network',
  bytea: 'binary',
  bit: 'binary',
  varbit: 'binary',
  point: 'geometry',
  line: 'geometry',
  lseg: 'geometry',
  box: 'geometry',
  path: 'geometry',
  polygon: 'geometry',
  circle: 'geometry',
  xml: 'document',
  jsonpath: 'document',
  tsvector: 'document',
  tsquery: 'document',
  pg_lsn: 'other',
};

/**
 * Extensions a copy may have (BR-15): they ship with PostgreSQL, and none opens a connection,
 * reads the server's files or runs jobs. An ordinary account can create them: `bloom` and
 * `earthdistance` need a superuser, which the account of the copies server isn't. Anything else is
 * left out and listed.
 */
export const ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  'btree_gin',
  'btree_gist',
  'citext',
  'cube',
  'dict_int',
  'fuzzystrmatch',
  'hstore',
  'intarray',
  'isn',
  'ltree',
  'pg_trgm',
  'pgcrypto',
  'plpgsql',
  'seg',
  'tablefunc',
  'unaccent',
  'uuid-ossp',
]);

const EXTENSION_TYPES: Readonly<Record<string, Family>> = {
  citext: 'text',
  hstore: 'document',
  ltree: 'text',
};

/** A row of pg_type, with what it points at. */
export interface TypeRow {
  oid: number;
  schema: string;
  name: string;
  /** pg_type.typtype: b base, c composite, d domain, e enum, p pseudo, r range, m multirange. */
  kind: string;
  /** The element of an array, the base of a domain or the subtype of a range; otherwise 0. */
  inner: number;
  /** The length or precision a domain sets; -1 for none. */
  modifier: number;
  /** The first value of an enum: its blank (BR-12). */
  firstLabel: string | null;
  array: boolean;
  extension: string | null;
}

/**
 * The schema whose `=` compares this type. Our sessions see only pg_catalog, where `citext = citext`
 * would silently compare letter by letter. An extension's operators live beside its type; the `=` of
 * arrays, ranges and enums is always PostgreSQL's own.
 */
export function operatorSchema(oid: number, types: ReadonlyMap<number, TypeRow>): string {
  const type = types.get(oid);
  if (!type || type.array) return 'pg_catalog';
  if (type.kind === 'd') return operatorSchema(type.inner, types);
  return type.kind === 'b' && type.extension !== null ? type.schema : 'pg_catalog';
}

export function describeType(oid: number, types: ReadonlyMap<number, TypeRow>): ColumnType {
  const plain = (family: Family, problem: string | null = null): ColumnType => ({
    family,
    base: types.get(oid)?.name ?? '',
    modifier: -1,
    array: false,
    range: false,
    problem,
  });

  const type = types.get(oid);
  if (!type) return plain('other', 'unknown type');
  if (type.extension !== null) {
    if (!ALLOWED_EXTENSIONS.has(type.extension)) {
      return plain('other', `type of the extension ${type.extension}, which copies can't have`);
    }
    if (!type.array) {
      const family = EXTENSION_TYPES[type.name];
      return family ? plain(family) : plain('other', 'unknown type');
    }
  }
  if (type.array) return { ...describeType(type.inner, types), array: true };

  switch (type.kind) {
    case 'b': {
      const family = type.schema === 'pg_catalog' ? BUILT_IN[type.name] : undefined;
      return family ? plain(family) : plain('other', 'unknown type');
    }
    case 'd': {
      const inner = describeType(type.inner, types);
      return type.modifier < 0 ? inner : { ...inner, modifier: type.modifier };
    }
    case 'e':
      return plain('enum');
    case 'r':
      return { ...describeType(type.inner, types), range: true };
    case 'm':
      return { ...describeType(type.inner, types), range: true, multirange: true };
    case 'c':
      return plain('other', 'composite type: it can only be left out');
    default:
      return plain('other', 'unknown type');
  }
}
