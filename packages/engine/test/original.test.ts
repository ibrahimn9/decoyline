import { format, inspect } from 'node:util';

import { expect, it } from 'vitest';

import { Original, reveal } from '../src/original.ts';

const SECRET = 'CANARY-original-9001';

it('never shows its value, however it is printed (BR-31)', () => {
  const value = new Original(SECRET);
  const error = new Error(`failed on ${String(value)}`, { cause: value });
  const shown = [
    String(value),
    'value: ' + (value as unknown as string),
    JSON.stringify({ value, list: [value] }),
    inspect({ value }, { depth: 10, showHidden: true }),
    format('%s %o %j', value, value, value),
    inspect(error, { showHidden: true }),
    Object.entries(value).join(),
    JSON.stringify(structuredClone(value)),
  ];
  for (const text of shown) expect(text).not.toContain(SECRET);
  expect(reveal(value)).toBe(SECRET);
});
