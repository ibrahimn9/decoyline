import { expect, it } from 'vitest';

import { judgeAll, scoreOf } from './detection/measure.ts';

const label = ({ table, column }: { table: string; column: string }) => `${table}.${column}`;

// The limits are a little under what was measured (reports/detection.md), so that a change that
// makes detection worse is noticed. Suggesting Keep for personal data has no tolerance.
it('keeps its quality on 500 invented columns in four languages (LLD 2 §6)', () => {
  const judged = judgeAll();
  expect(judged).toHaveLength(500);
  expect(new Set(judged.map((c) => `${c.language} ${label(c)}`)).size).toBe(500);

  const score = scoreOf(judged);
  expect(score.wronglyKeep.map(label)).toEqual([]);
  const share = ([part, all]: [number, number]) => part / all;
  expect(share(score.recall)).toBeGreaterThan(0.95);
  expect(share(score.precision)).toBeGreaterThan(0.98);
  expect(share(score.groupRight)).toBeGreaterThan(0.98);
});
