import pg from 'pg';

import { CopiesError } from './server.ts';
import type { Statement, Token } from './statements.ts';

/** One statement of the structure, with a name for messages that holds no text of its own. */
export interface Step {
  sql: string;
  label: string;
}

const isPartOfName = ({ kind, value }: Token) =>
  kind === 'name' || kind === 'word' || (kind === 'other' && value === '.');

/** `create index crm.customers_email_idx`: the words and the names a statement starts with. */
export function labelOf({ tokens }: Statement): string {
  const first = tokens.findIndex((token) => !isPartOfName(token));
  const start = tokens.slice(0, first < 0 ? tokens.length : first);
  const words: string[] = [];
  for (const { value } of start.slice(0, 12)) {
    const last = words.at(-1);
    if (value === '.' || last?.endsWith('.')) words[words.length - 1] = `${last ?? ''}${value}`;
    else words.push(value);
  }
  return words.slice(0, 8).join(' ');
}

/** Runs the steps in order. The error names the step and PostgreSQL's code, never its text. */
export async function runSteps(client: pg.Client, steps: readonly Step[]): Promise<void> {
  for (const { sql, label } of steps) {
    try {
      await client.query(writtenByTools(sql));
    } catch (error) {
      if (!(error instanceof pg.DatabaseError)) throw error;
      const { code = 'unknown', column } = error;
      const place = column === undefined ? label : `${label} (${column})`;
      throw new CopiesError(`The copies server refused “${place}” (${code})${hintOf(code)}.`);
    }
  }
}

/** PostgreSQL's own tools wrote it, and `rewrite` took out what doesn't belong in a copy. */
const writtenByTools = (text: string) => text;

const HINTS: Readonly<Record<string, string>> = {
  '23503': ': a row points at one that isn’t in the copy',
  '23505': ': two rows have the same value',
  '23P01': ': two rows exclude each other',
  '0A000': ': this server can’t do it',
  '58P01': ': an extension isn’t installed on this server',
};
const hintOf = (code: string): string => HINTS[code] ?? '';
