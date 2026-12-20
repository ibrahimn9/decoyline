import { UnreadableSqlError } from './statements.ts';
import type { Statement, Token } from './statements.ts';
import { nameKey } from '../structure/leave-out.ts';
import type { LeftOut, TableChange } from '../structure/leave-out.ts';

export interface Rewriting {
  leftOut: Pick<LeftOut, 'tables' | 'domains' | 'labels'>;
  /** Whether a table or an index of this name is left out. */
  isGone: (schema: string, name: string) => boolean;
}

/**
 * Takes out of one statement what must not be in a copy (BR-14). Defaults, checks, formulas and
 * enum labels are part of a longer text, so they can't be left out with the list of `pg_restore`.
 * Answers null if nothing of the statement is left.
 */
export function rewrite(statement: Statement, rules: Rewriting): string | null {
  const { tokens } = statement;
  const is = (at: number, ...words: string[]) =>
    words.every((word, i) => isWord(tokens[at + i], word));

  if (is(0, 'create', 'unlogged')) {
    // A crash of the copies server would empty it, and nobody would notice.
    const [first, unlogged, ...rest] = tokens;
    const cut = { from: unlogged?.from ?? 0, to: rest[0]?.from ?? 0 };
    return rewrite(without(statement, [cut], [first, ...rest]), rules);
  }
  if (is(0, 'create', 'table')) return createTable(statement, rules);
  if (is(0, 'create', 'sequence')) return withoutStart(statement).text;
  if (is(0, 'create', 'domain')) return createDomain(statement, rules);
  if (is(0, 'create', 'type')) return createType(statement, rules);
  if (is(0, 'alter', 'table')) return alterTable(statement, rules);
  if (is(0, 'alter', 'sequence')) return alterSequence(statement, rules);
  if (is(0, 'alter', 'index')) {
    const index = readName(tokens, 2);
    if (!is(index.next, 'attach', 'partition')) return statement.text;
    const part = readName(tokens, index.next + 2);
    return [index, part].some(({ schema, name }) => rules.isGone(schema, name))
      ? null
      : statement.text;
  }
  return statement.text;
}

const isWord = (token: Token | undefined, word: string) =>
  token?.kind === 'word' && token.value === word;
const isSign = (token: Token | undefined, sign: string) =>
  token?.kind === 'other' && token.value === sign;
const isName = (token: Token | undefined) => token?.kind === 'word' || token?.kind === 'name';

interface Span {
  from: number;
  to: number;
}

/** The statement without these parts. The tokens that stay keep pointing at their text. */
function without(
  { text }: Statement,
  cuts: readonly Span[],
  tokens: readonly (Token | undefined)[],
): Statement {
  const moved = (at: number) =>
    at - cuts.reduce((sum, { from, to }) => (from < at ? sum + to - from : sum), 0);
  return {
    text: cutOut(text, cuts),
    tokens: tokens.flatMap((token) =>
      token ? [{ ...token, from: moved(token.from), to: moved(token.to) }] : [],
    ),
  };
}

function cutOut(text: string, cuts: readonly Span[], from = 0, to = text.length): string {
  let at = from;
  let left = '';
  for (const cut of [...cuts].sort((a, b) => a.from - b.from)) {
    if (cut.from < at || cut.to > to) continue;
    left += text.slice(at, cut.from);
    at = cut.to;
  }
  return left + text.slice(at, to);
}

/** pg_dump always writes the schema. */
function readName(tokens: readonly Token[], at: number) {
  const [schema, dot, name] = tokens.slice(at, at + 3);
  if (!schema || !name || !isName(schema) || !isSign(dot, '.') || !isName(name)) {
    throw new UnreadableSqlError('pg_dump wrote a name we don’t understand');
  }
  return { schema: schema.value, name: name.value, next: at + 3 };
}

/** The parts between the commas of the bracket that opens at `open`. */
function partsOf(tokens: readonly Token[], open: number): { parts: Token[][]; close: number } {
  const depth = tokens[open]?.depth ?? 0;
  const close = tokens.findIndex(
    (token, i) => i > open && isSign(token, ')') && token.depth === depth,
  );
  if (close < 0) throw new UnreadableSqlError('pg_dump wrote a list without an end');
  const parts: Token[][] = [];
  let part: Token[] = [];
  for (const token of tokens.slice(open + 1, close)) {
    if (isSign(token, ',') && token.depth === depth + 1) {
      parts.push(part);
      part = [];
    } else part.push(token);
  }
  if (part.length > 0) parts.push(part);
  return { parts, close };
}

function createTable(statement: Statement, { leftOut }: Rewriting): string {
  const { text, tokens } = statement;
  const { schema, name, next } = readName(tokens, 2);
  const change = leftOut.tables.get(nameKey(schema, name));
  if (!change) return text;

  const open = isWord(tokens[next], 'of') ? readName(tokens, next + 1).next : next;
  let end = open - 1;
  let written = text.slice(0, tokens[end]?.to);
  if (isSign(tokens[open], '(')) {
    const { parts, close } = partsOf(tokens, open);
    const kept = parts.flatMap((part) => tablePart(text, part, change) ?? []);
    written = `${text.slice(0, tokens[open]?.from)}(\n    ${kept.join(',\n    ')}\n)`;
    end = close;
  }
  const by = tokens.findIndex(
    (token, i) =>
      i > end && token.depth === 0 && isWord(token, 'partition') && isWord(tokens[i + 1], 'by'),
  );
  if (change.flat && by < 0) {
    throw new UnreadableSqlError('pg_dump wrote a partitioned table we don’t understand');
  }
  // Only the storage settings of a table can follow, and a partitioned one has none.
  const until = change.flat ? tokens[by - 1]?.to : text.length;
  return written + text.slice(tokens[end]?.to, until);
}

function tablePart(text: string, part: readonly Token[], change: TableChange): string | null {
  const [first, second] = part;
  if (!first || !isName(first)) {
    throw new UnreadableSqlError('pg_dump wrote a table we don’t understand');
  }
  const whole = text.slice(first.from, part.at(-1)?.to);
  if (isWord(first, 'constraint') && isName(second)) {
    if (isWord(part[2], 'check')) return change.checks.has(second?.value ?? '') ? null : whole;
    // PostgreSQL 18 names the rule that a column can't be empty.
    const isNotNull = isWord(part[2], 'not') && isWord(part[3], 'null');
    return isNotNull && change.columns.has(part[4]?.value ?? '') ? null : whole;
  }
  if (change.columns.has(first.value)) return null;
  if (!change.defaults.has(first.value)) return whole;

  const depth = first.depth;
  const at = part.findIndex(
    (token, i) =>
      i > 0 && token.depth === depth && (isWord(token, 'default') || isWord(token, 'generated')),
  );
  if (at < 0) return whole;
  return cutOut(
    text,
    [{ from: part[at - 1]?.to ?? 0, to: part[endOfFormula(part, at) - 1]?.to ?? 0 }],
    first.from,
    part.at(-1)?.to,
  );
}

/**
 * A formula ends where the next rule of the column begins. Inside one, PostgreSQL writes `NOT`
 * and `COLLATE` in brackets.
 */
function endOfFormula(part: readonly Token[], start: number): number {
  const depth = part[start]?.depth;
  const end = part.findIndex(
    (token, i) =>
      i > start &&
      token.depth === depth &&
      (isWord(token, 'constraint') ||
        isWord(token, 'collate') ||
        (isWord(token, 'not') && isWord(part[i + 1], 'null'))),
  );
  return end < 0 ? part.length : end;
}

function createDomain(statement: Statement, { leftOut }: Rewriting): string {
  const { text, tokens } = statement;
  const { schema, name } = readName(tokens, 2);
  const change = leftOut.domains.get(nameKey(schema, name));
  if (!change) return text;
  const cuts: Span[] = [];
  for (const [i, token] of tokens.entries()) {
    if (token.depth > 0) continue;
    const isDefault = change.default && isWord(token, 'default');
    const isCheck =
      isWord(token, 'constraint') &&
      isWord(tokens[i + 2], 'check') &&
      change.checks.has(tokens[i + 1]?.value ?? '');
    if (isDefault || isCheck) {
      cuts.push({ from: token.from, to: tokens[endOfFormula(tokens, i) - 1]?.to ?? text.length });
    }
  }
  return cutOut(text, cuts);
}

function createType(statement: Statement, { leftOut }: Rewriting): string {
  const { text, tokens } = statement;
  const { schema, name, next } = readName(tokens, 2);
  const renamed = leftOut.labels.get(nameKey(schema, name));
  if (!renamed || !isWord(tokens[next], 'as') || !isWord(tokens[next + 1], 'enum')) return text;
  const { parts } = partsOf(tokens, next + 2);
  const labels = parts.map(([label]) => label?.value ?? '');
  if ([...renamed.keys()].some((label) => !labels.includes(label))) {
    throw new UnreadableSqlError('pg_dump wrote a type we don’t understand');
  }
  // A neutral name has letters, digits and `_` only.
  const written = parts.map(([label]) => {
    const neutral = renamed.get(label?.value ?? '');
    return neutral === undefined ? text.slice(label?.from, label?.to) : `'${neutral}'`;
  });
  return `${text.slice(0, tokens[next + 2]?.from)}(${written.join(', ')})`;
}

function alterTable(statement: Statement, { leftOut, isGone }: Rewriting): string | null {
  const { text, tokens } = statement;
  const only = isWord(tokens[2], 'only') ? 1 : 0;
  const { schema, name, next } = readName(tokens, 2 + only);
  if (isWord(tokens[next], 'attach') && isWord(tokens[next + 1], 'partition')) {
    const part = readName(tokens, next + 2);
    return isGone(part.schema, part.name) ? null : text;
  }
  if (isWord(tokens[next], 'alter') && isWord(tokens[next + 1], 'column')) {
    const column = tokens[next + 2]?.value ?? '';
    if (leftOut.tables.get(nameKey(schema, name))?.columns.has(column)) return null;
    return withoutStart(statement).text;
  }
  return text;
}

/** `ALTER SEQUENCE a.s OWNED BY a.t.id` */
function alterSequence({ text, tokens }: Statement, { leftOut, isGone }: Rewriting): string | null {
  const sequence = readName(tokens, 2);
  if (!isWord(tokens[sequence.next], 'owned')) return text;
  const table = readName(tokens, sequence.next + 2);
  const column = tokens[table.next + 1]?.value ?? '';
  const change = leftOut.tables.get(nameKey(table.schema, table.name));
  const gone =
    isGone(sequence.schema, sequence.name) ||
    isGone(table.schema, table.name) ||
    change?.columns.has(column);
  return gone ? null : text;
}

/**
 * Where a sequence began says something about production. Without it, it starts at its lowest
 * value, and the rows of a copy are numbered from there (BR-32).
 */
function withoutStart(statement: Statement): Statement {
  const { tokens } = statement;
  const at = tokens.findIndex(
    (token, i) => isWord(token, 'start') && isWord(tokens[i + 1], 'with'),
  );
  if (at < 0) return statement;
  const end = at + (isSign(tokens[at + 2], '-') ? 4 : 3);
  return without(
    statement,
    [{ from: tokens[at]?.from ?? 0, to: tokens[end - 1]?.to ?? 0 }],
    tokens.filter((_, i) => i < at || i >= end),
  );
}
