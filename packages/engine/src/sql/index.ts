/**
 * The only place that turns names and text into SQL (tech spec §3). Table and column names from
 * a source are untrusted input: a table can be called `x"; DROP TABLE y; --`.
 *
 * Values are always parameters. `literal` exists for the few statements where PostgreSQL accepts
 * no parameter, such as CREATE ROLE … PASSWORD.
 */

declare const trusted: unique symbol;

/** SQL that was built here. A plain string isn't accepted where this type is asked for. */
export type SqlText = string & { readonly [trusted]: true };

/** PostgreSQL silently cuts longer names, which could then point at another object. */
const MAX_NAME_BYTES = 63;

export class InvalidSqlNameError extends Error {
  override readonly name = 'InvalidSqlNameError';
}

export function quoteIdent(name: string): SqlText {
  // The name itself is left out of the messages: it is untrusted and may be sensitive.
  if (name === '') throw new InvalidSqlNameError('a name is empty');
  if (name.includes('\0')) throw new InvalidSqlNameError('a name contains a zero byte');
  if (Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) {
    throw new InvalidSqlNameError(`a name is longer than ${MAX_NAME_BYTES} bytes`);
  }
  return `"${name.replaceAll('"', '""')}"` as SqlText;
}

/** `"schema"."table"`, or any other dotted name. */
export function qualified(...names: [string, ...string[]]): SqlText {
  return names.map(quoteIdent).join('.') as SqlText;
}

/**
 * A type as `format_type` writes it, which quotes names itself: `numeric(10,2)`, `"My type"[]`.
 * It comes from the catalogs of a source, so anything that could be more than a type is refused.
 */
export function typeName(formatted: string): SqlText {
  if (!/^(?:"(?:[^"]|"")+"(?!")|-(?=\d)|[a-z0-9_ .,()[\]])+$/.test(formatted)) {
    throw new InvalidSqlNameError('a type has an unexpected name');
  }
  return formatted as SqlText;
}

/** For the places that take no parameter, such as `FETCH 100` and `$1` itself. */
export function wholeNumber(value: number): SqlText {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('not a whole number');
  return String(value) as SqlText;
}

export function literal(value: string): SqlText {
  if (value.includes('\0')) throw new InvalidSqlNameError('a text contains a zero byte');
  const quoted = `'${value.replaceAll("'", "''").replaceAll('\\', '\\\\')}'`;
  // The E form reads backslashes the same way whatever standard_conforming_strings says.
  return (value.includes('\\') ? ` E${quoted}` : quoted) as SqlText;
}

/**
 * A condition as `pg_get_expr` wrote it: PostgreSQL quoted every name and value in it. It can only
 * be run where it came from, so never in our own database.
 */
export const writtenByPostgres = (expression: string): SqlText => `(${expression})` as SqlText;

/** sql`SELECT ${quoteIdent(column)} FROM ${qualified(schema, table)} WHERE id = $1` */
export function sql(strings: TemplateStringsArray, ...parts: SqlText[]): SqlText {
  return strings.reduce((text, next, i) => `${text}${parts[i - 1] ?? ''}${next}`) as SqlText;
}

export function joinSql(parts: readonly SqlText[], separator: SqlText): SqlText {
  return parts.join(separator) as SqlText;
}

export { passwordVerifier } from './scram.ts';
