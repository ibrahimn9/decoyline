import { readFile } from 'node:fs/promises';

import { connectPool } from '@decoyline/db';
import { createLogger, Registry } from '@decoyline/runtime';
import { expect, it } from 'vitest';

import { watchState, WorkerMetrics } from '../src/metrics.ts';

it('suggests alerts only on metrics that exist (HLD §8)', async () => {
  const registry = new Registry();
  new WorkerMetrics(registry);
  // Nothing connects: the names are there before anybody asks for numbers.
  const url = 'postgres://nobody:x@127.0.0.1:1/none';
  watchState(registry, {
    pool: connectPool(url, { max: 1, onIdleError: () => undefined }),
    copiesUrl: url,
    diskBytes: 1,
    logger: createLogger({ service: 'worker', level: 'silent' }),
  });
  const file = await readFile(
    new URL('../../../infra/prometheus/alerts.yml', import.meta.url),
    'utf8',
  );
  const used = [...new Set(file.match(/\bdecoyline_\w+/g))];
  expect(used.length).toBeGreaterThan(4);
  const known = registry.getMetricsAsArray().map(({ name }) => name);
  expect(used.filter((name) => !known.includes(name))).toEqual([]);
});
