import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { columnAction, keepsDefinition } from '../src/mask/index.ts';
import type { ColumnNow, ColumnRule } from '../src/mask/index.ts';

const column: ColumnNow = { typeName: 'text', problem: null, generated: false };
const kept: ColumnRule = { state: 'kept', maskKind: null, options: {}, forType: 'text' };
const masked: ColumnRule = { ...kept, state: 'masked', maskKind: 'email', options: { a: 1 } };

describe('what a refresh does with a column (ADR-008)', () => {
  it('follows a current decision', () => {
    expect(columnAction(column, kept)).toEqual({ do: 'keep' });
    expect(columnAction(column, masked)).toEqual({ do: 'mask', kind: 'email', options: { a: 1 } });
    expect(columnAction({ ...column, generated: true }, undefined)).toEqual({ do: 'computed' });
  });

  it.each<[string, ColumnNow, ColumnRule | undefined]>([
    ['no decision', column, undefined],
    ['Needs review', column, { ...kept, state: 'needs_review' }],
    ['Left out', column, { ...kept, state: 'left_out' }],
    ['a decision for another type', { ...column, typeName: 'jsonb' }, kept],
    ['a longer type', { ...column, typeName: 'character varying(80)' }, masked],
    ['an unknown type', { ...column, problem: 'unknown type' }, kept],
    ['a mask without a kind', column, { ...masked, maskKind: null }],
    ['a state from a newer version', column, { ...kept, state: 'shared' as 'kept' }],
  ])('leaves it out with %s', (_, now, rule) => {
    expect(columnAction(now, rule)).toEqual({ do: 'leave_out' });
  });

  it('reads values only for a Kept or Masked column of the type that was reviewed', async () => {
    const type = fc.constantFrom('text', 'jsonb', 'integer');
    await fc.assert(
      fc.property(
        fc.record({
          typeName: type,
          problem: fc.constantFrom(null, 'unknown type'),
          generated: fc.boolean(),
        }),
        fc.option(
          fc.record({
            state: fc.constantFrom('needs_review', 'masked', 'kept', 'left_out'),
            maskKind: fc.constantFrom(null, 'email'),
            options: fc.constant({}),
            forType: type,
          }),
          { nil: undefined },
        ),
        (now, rule) => {
          const action = columnAction(now, rule).do;
          if (action !== 'keep' && action !== 'mask') return;
          expect(now).toMatchObject({ problem: null, generated: false });
          expect(rule?.forType).toBe(now.typeName);
          expect(rule?.state).toBe(action === 'keep' ? 'kept' : 'masked');
        },
      ),
    );
  });
});

it('creates a matched definition only if this exact text was kept (BR-14)', () => {
  const [print, other] = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)];
  expect(keepsDefinition(print, { keep: true, forPrint: print })).toBe(true);
  expect(keepsDefinition(print, { keep: true, forPrint: other })).toBe(false);
  expect(keepsDefinition(print, { keep: false, forPrint: print })).toBe(false);
  expect(keepsDefinition(print, undefined)).toBe(false);
});
