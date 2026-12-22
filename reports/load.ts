// `node reports/load.ts --gb 20 --share 16`: makes the reference source (once), runs the real
// product on it, and writes what it measured to reports/data. Needs `pnpm build` and Docker.
//
//   --gb       size of the source, 20 for the reference setup
//   --share    percent of customers; several with commas run one after another
//   --plans    only plans, no refresh and no copy
//   --profile  also writes a processor profile of the worker
//   --build    only makes the source of this size, and stops
//   --remove   deletes the source of this size and does nothing else

import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { startDecoyline, withClient } from '@decoyline/testing';

import { LoadedProduct } from './load/product.ts';
import { customersFor } from './load/reference-source.ts';
import { removeVolume, startLoadCopies, startReferenceSource } from './load/servers.ts';
import { watch } from './load/watch.ts';
import type { Watched } from './load/watch.ts';

const { values: wanted } = parseArgs({
  options: {
    gb: { type: 'string', default: '20' },
    share: { type: 'string', default: '16' },
    plans: { type: 'boolean', default: false },
    profile: { type: 'boolean', default: false },
    build: { type: 'boolean', default: false },
    remove: { type: 'boolean', default: false },
  },
});
const customers = customersFor(Number(wanted.gb));
const data = fileURLToPath(new URL('data/', import.meta.url));
mkdirSync(data, { recursive: true });

const began = performance.now();
const say = (line: string) => {
  const seconds = ((performance.now() - began) / 1000).toFixed(0).padStart(5);
  process.stdout.write(`${seconds}s  ${line}\n`);
};

if (wanted.remove) {
  await removeVolume(`decoyline-load-source-${customers}`);
  process.exit(0);
}
if (wanted.build) {
  const source = await startReferenceSource(customers, say);
  say('the source is ready');
  await source.stop();
  process.exit(0);
}

interface StepTime {
  step: string;
  seconds: number;
  /** Processor time of the worker. */
  cpu: number;
  /** The most memory of the worker in this step, in MB. */
  memory: number;
}

/** The worker writes each step to its log with the time. */
function stepTimes(log: string, from: number, to: number, { moments }: Watched): StepTime[] {
  const steps = log
    .split('\n')
    .filter((line) => line.includes('"step":"'))
    .map((line) => JSON.parse(line) as { time: string | number; step: string })
    .map(({ time, step }) => ({ at: new Date(time).getTime(), step }))
    .filter(({ at }) => at >= from && at <= to);
  steps.unshift({ at: from, step: 'read the structure' });
  return steps.map(({ at, step }, i) => {
    const end = steps[i + 1]?.at ?? to;
    const during = moments.filter((moment) => moment.at >= at && moment.at <= end);
    return {
      step,
      seconds: (end - at) / 1000,
      cpu: (during.at(-1)?.cpu ?? 0) - (during[0]?.cpu ?? 0),
      memory: Math.max(0, ...during.map(({ memory }) => memory)) / 1024 ** 2,
    };
  });
}

/** Every 10 seconds: connections running a query, and how busy the worker was. */
function timeline({ moments }: Watched): string[] {
  const start = moments[0]?.at ?? 0;
  const lines: string[] = [];
  for (let from = start; from < (moments.at(-1)?.at ?? 0); from += 10_000) {
    const during = moments.filter(({ at }) => at >= from && at < from + 10_000);
    const busy = during.reduce((sum, moment) => sum + moment.busy, 0) / (during.length || 1);
    const cpu = ((during.at(-1)?.cpu ?? 0) - (during[0]?.cpu ?? 0)) / 10;
    const bar = '#'.repeat(Math.round(busy * 4));
    lines.push(
      `${String((from - start) / 1000).padStart(4)} s  source ${busy.toFixed(1)} ${bar.padEnd(16)} worker ${(100 * cpu).toFixed(0).padStart(3)}%`,
    );
  }
  return lines;
}

/** Megabytes that the chosen keys held, as the worker logged it. */
function keyMemory(log: string, from: number, to: number): number | null {
  const line = log
    .split('\n')
    .filter((text) => text.includes('"keys":'))
    .map((text) => JSON.parse(text) as { time: string | number; keys: number })
    .find(({ time }) => new Date(time).getTime() >= from && new Date(time).getTime() <= to);
  return line?.keys ?? null;
}

const [source, copies] = await Promise.all([
  startReferenceSource(customers, say),
  startLoadCopies(),
]);
const size = await withClient(source.adminUrl, async (client) => {
  const { rows } = await client.query<{ bytes: number; rows: number; version: string }>(
    `SELECT pg_database_size('shop')::float8 AS bytes, current_setting('server_version') AS version,
            (SELECT sum(reltuples)::float8 FROM pg_class WHERE relkind = 'r'
             AND relnamespace::regnamespace::text IN ('shop', 'catalog', 'billing', 'support')) AS rows`,
  );
  return rows[0] ?? { bytes: 0, rows: 0, version: '' };
});
say(`the source has ${(size.bytes / 1024 ** 3).toFixed(1)} GB and ${Math.round(size.rows)} rows`);

const running = await startDecoyline(
  4300,
  fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
  {
    source,
    copies,
    workerOptions: wanted.profile ? `--cpu-prof --cpu-prof-dir=${data}` : '',
  },
);
const results: unknown[] = [];
// Interrupted, it still stops what it started.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void running.stop().finally(() => process.exit(1));
  });
}
try {
  const product = await LoadedProduct.open(running.url, running.log(), source.readerUrl);
  say('the source is connected and every column is decided');
  const target = { pid: running.workerPid, adminUrl: source.adminUrl };
  for (const share of wanted.share.split(',').map(Number)) {
    await product.chooseSlice(share);
    if (wanted.plans) {
      const start = performance.now();
      const [plan, watched] = await watch(target, () => product.plan());
      const seconds = (performance.now() - start) / 1000;
      const memory = Math.max(...watched.moments.map((moment) => moment.memory)) / 1024 ** 2;
      say(
        `${share}%: a plan of ${plan.result?.rows ?? 0} rows in ${seconds.toFixed(1)} s, ${memory.toFixed(0)} MB`,
      );
      results.push({ share, plan: plan.result, seconds, memory, source: watched.source });
      for (const line of timeline(watched)) say(`   ${line}`);
      continue;
    }
    const from = Date.now();
    const [refresh, watched] = await watch(target, () => product.refresh());
    const to = Date.now();
    const steps = stepTimes(running.log(), from, to, watched);
    const keys = keyMemory(running.log(), from, to);
    say(
      `${share}%: ${refresh.rows ?? 0} rows, ${((refresh.size_bytes ?? 0) / 1024 ** 2).toFixed(0)} MB, in ${((to - from) / 1000).toFixed(0)} s`,
    );
    for (const { step, seconds, cpu, memory } of steps) {
      say(
        `   ${step.padEnd(20)} ${seconds.toFixed(1).padStart(7)} s  worker ${cpu.toFixed(1).padStart(6)} s  ${memory.toFixed(0)} MB`,
      );
    }
    const report = await product.check(refresh.id);
    const copy = await product.copy(`copy ${share}`);
    say(`   a copy in ${copy.toFixed(1)} s; the chosen keys held ${keys ?? '?'} MB`);
    results.push({
      share,
      refresh,
      report,
      steps,
      keys,
      copy,
      seconds: (to - from) / 1000,
      source: watched.source,
    });
  }
} catch (error) {
  writeFileSync(`${data}failed.log`, running.log());
  throw error;
} finally {
  writeFileSync(
    `${data}load-${wanted.gb}gb-${wanted.share.replaceAll(',', '_')}${wanted.plans ? '-plans' : ''}.json`,
    JSON.stringify(
      {
        at: new Date().toISOString(),
        machine: {
          processors: cpus().length,
          memory: Math.round(totalmem() / 1024 ** 3),
          node: process.version,
        },
        size,
        customers,
        results,
      },
      null,
      1,
    ),
  );
  await running.stop();
}
say('done');
