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

export function literal(value: string): SqlText {
  if (value.includes('\0')) throw new InvalidSqlNameError('a text contains a zero byte');
  const quoted = `'${value.replaceAll("'", "''").replaceAll('\\', '\\\\')}'`;
  // The E form reads backslashes the same way whatever standard_conforming_strings says.
  return (value.includes('\\') ? ` E${quoted}` : quoted) as SqlText;
}

/** sql`SELECT ${quoteIdent(column)} FROM ${qualified(schema, table)} WHERE id = $1` */
export function sql(strings: TemplateStringsArray, ...parts: SqlText[]): SqlText {
  return strings.reduce((text, next, i) => `${text}${parts[i - 1] ?? ''}${next}`) as SqlText;
}

export function joinSql(parts: readonly SqlText[], separator: SqlText): SqlText {
  return parts.join(separator) as SqlText;
}
