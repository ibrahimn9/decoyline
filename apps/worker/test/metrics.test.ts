import { Registry } from '@decoyline/runtime';
import { expect, it } from 'vitest';

import { WorkerMetrics } from '../src/metrics.ts';

function followed() {
  const registry = new Registry();
  let now = 0;
  const one = new WorkerMetrics(registry).follow(() => now);
  const wait = (seconds: number) => (now += seconds * 1000);
  return { registry, one, wait };
}

it('measures each step, the time on production and the rows', async () => {
  const { registry, one, wait } = followed();
  one.step('connect');
  wait(2);
  one.step('load');
  one.rows('shop.orders', 100);
  one.rows('shop.items', 40);
  one.rows('shop.orders', 250);
  wait(8);
  one.step('build');
  wait(5);
  one.end();
  const text = await registry.metrics();
  expect(text).toContain('decoyline_refresh_step_seconds_sum{step="connect"} 2');
  expect(text).toContain('decoyline_refresh_step_seconds_sum{step="load"} 8');
  expect(text).toContain('decoyline_refresh_step_seconds_sum{step="build"} 5');
  // Building needs no source, so production waits for nothing then.
  expect(text).toContain('decoyline_source_connected_seconds_sum 10');
  expect(text).toContain('decoyline_rows_copied_total 290');
  // The names of tables are the customer's: they stay out of labels.
  expect(text).not.toContain('shop');
});

it('counts the time of a refresh that ends early, but not of one that never connected', async () => {
  const early = followed();
  early.one.step('connect');
  early.wait(3);
  early.one.end();
  expect(await early.registry.metrics()).toContain('decoyline_source_connected_seconds_sum 3');
  const never = followed();
  never.wait(3);
  never.one.end();
  expect(await never.registry.metrics()).toContain('decoyline_source_connected_seconds_count 0');
});
