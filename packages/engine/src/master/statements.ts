/** A piece of SQL that means something. Spaces and comments aren't here. */
export interface Token {
  kind: 'word' | 'name' | 'text' | 'other';
  /** A word in lower case, a quoted name or text without its quotes, or one character. */
  value: string;
  from: number;
  to: number;
  /** How many brackets are open around it. */
  depth: number;
}

export interface Statement {
  text: string;
  tokens: readonly Token[];
}

export class UnreadableSqlError extends Error {
  override readonly name = 'UnreadableSqlError';
}

/** Never repeats the SQL: it can hold a value someone typed (BR-31). */
const unreadable = (what: string) => new UnreadableSqlError(`pg_dump wrote ${what}`);

const WORD = /[\p{L}_\u0080-\uffff][\p{L}\p{N}_$\u0080-\uffff]*/uy;
const SPACE = /\s+|--[^\n]*/y;
const QUOTED_NAME = /"((?:[^"]|"")*)"/y;
const TEXT = /'((?:[^']|'')*)'/y;
const ESCAPED_TEXT = /[eE]'((?:[^'\\]|''|\\[\s\S])*)'/y;
const DOLLARS = /\$(?:[\p{L}_\u0080-\uffff][\p{L}\p{N}_\u0080-\uffff]*)?\$/uy;
const NUMBER = /\d[\w.]*/y;
/** pg_restore puts its script between these two, against commands hidden for `psql`. */
const GUARD = /\\(?:un)?restrict [A-Za-z0-9]+(?=\n|$)/y;

/**
 * Splits what `pg_restore` writes into statements. It reads quotes, dollar quotes, comments and
 * brackets the way PostgreSQL does, because a name or a function body can hold `;` or `--`.
 * Anything it doesn't understand is an error, so nothing is run half-read.
 */
export function readStatements(sql: string): Statement[] {
  const statements: Statement[] = [];
  let tokens: Token[] = [];
  let start = 0;
  let at = 0;
  let depth = 0;
  // `CREATE FUNCTION … BEGIN ATOMIC a; b; END` is one statement.
  let blocks = 0;

  const match = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    return pattern.exec(sql);
  };
  const push = (kind: Token['kind'], value: string, length: number) => {
    if (tokens.length === 0) start = at;
    tokens.push({ kind, value, from: at - start, to: at - start + length, depth });
    at += length;
  };
  const isRoutine = () => {
    const words = tokens.slice(0, 4).map(({ value }) => value);
    return words[0] === 'create' && words.some((w) => w === 'function' || w === 'procedure');
  };

  while (at < sql.length) {
    const space = match(SPACE);
    if (space) {
      at += space[0].length;
      continue;
    }
    if (sql.startsWith('/*', at)) {
      at = endOfComment(sql, at);
      continue;
    }
    const character = sql[at] ?? '';
    if (character === '\\' && tokens.length === 0) {
      const guard = match(GUARD);
      if (!guard) throw unreadable('a command we don’t know');
      at += guard[0].length;
      continue;
    }
    const escaped = match(ESCAPED_TEXT);
    if (escaped) {
      push('text', readEscapes(escaped[1] ?? ''), escaped[0].length);
      continue;
    }
    if (character === "'") {
      const text = match(TEXT);
      if (!text) throw unreadable('a text without an end');
      push('text', (text[1] ?? '').replaceAll("''", "'"), text[0].length);
      continue;
    }
    if (character === '"') {
      const name = match(QUOTED_NAME);
      if (!name) throw unreadable('a name without an end');
      push('name', (name[1] ?? '').replaceAll('""', '"'), name[0].length);
      continue;
    }
    const dollars = match(DOLLARS);
    if (dollars) {
      const tag = dollars[0];
      const end = sql.indexOf(tag, at + tag.length);
      if (end < 0) throw unreadable('a text without an end');
      push('text', sql.slice(at + tag.length, end), end + tag.length - at);
      continue;
    }
    const word = match(WORD);
    if (word) {
      const value = word[0].toLowerCase();
      if (depth === 0 && isRoutine()) {
        if (value === 'begin' || (value === 'case' && blocks > 0)) blocks += 1;
        if (value === 'end' && blocks > 0) blocks -= 1;
      }
      push('word', value, word[0].length);
      continue;
    }
    const number = match(NUMBER);
    if (number) {
      push('other', number[0], number[0].length);
      continue;
    }
    if (character === ';' && depth === 0 && blocks === 0) {
      if (tokens.length > 0) statements.push({ text: sql.slice(start, at), tokens });
      tokens = [];
      at += 1;
      continue;
    }
    if (character === ')' || character === ']') depth -= 1;
    if (depth < 0) throw unreadable('a bracket without a beginning');
    push('other', character, 1);
    if (character === '(' || character === '[') depth += 1;
  }
  if (tokens.length > 0) throw unreadable('a statement without an end');
  return statements;
}

function endOfComment(sql: string, from: number): number {
  let depth = 0;
  let at = from;
  do {
    if (at >= sql.length) throw unreadable('a comment without an end');
    const open = sql.startsWith('/*', at);
    const close = sql.startsWith('*/', at);
    depth += open ? 1 : close ? -1 : 0;
    at += open || close ? 2 : 1;
  } while (depth > 0);
  return at;
}

const ESCAPES: Readonly<Record<string, string>> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

const readEscapes = (text: string): string =>
  text.replace(/\\(.)|''/gs, (_, letter: string | undefined) =>
    letter === undefined ? "'" : (ESCAPES[letter] ?? letter),
  );
