import { expect, it } from 'vitest';

import { healthSchema } from '../src/index.ts';

it('accepts exactly the health answer', () => {
  expect(healthSchema.parse({ status: 'ok' })).toEqual({ status: 'ok' });
  expect(healthSchema.safeParse({ status: 'ok', version: '1' }).success).toBe(false);
});
