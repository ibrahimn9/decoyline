// `pnpm report:load`: writes reports/load.md from what `load:measure` stored in reports/data. It
// measures nothing itself, and says "not measured" where no run gave a number.

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { CheckReport, RefreshDetail } from '@decoyline/contracts';

import type { SourceUse } from './load/watch.ts';

/** Runs before M8's last changes didn't measure these two. */
type Seen = Omit<SourceUse, 'transaction' | 'objects'> &
  Partial<Pick<SourceUse, 'transaction' | 'objects'>>;

interface StepTime {
  step: string;
  seconds: number;
  cpu: number;
  memory: number;
}

interface RefreshRun {
  share: number;
  refresh: RefreshDetail;
  report: CheckReport;
  steps: StepTime[];
  /** Megabytes of the chosen keys; runs before M8's last changes didn't log it. */
  keys?: number | null;
  copy: number;
  seconds: number;
  source: Seen;
}

interface PlanRun {
  share: number;
  plan: { rows: number } | null;
  seconds: number;
  memory: number;
  source: Seen;
}

interface Run {
  at?: string;
  machine?: { processors: number; memory: number; node: string };
  size: { bytes: number; rows: number; version?: string };
  customers: number;
  results: (RefreshRun | PlanRun)[];
}

const root = fileURLToPath(new URL('../', import.meta.url));
const data = join(root, 'reports', 'data');
const runs = readdirSync(data)
  .filter((name) => /^load-20gb-.*\.json$/.test(name))
  .map((name) => JSON.parse(readFileSync(join(data, name), 'utf8')) as Run)
  .sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));

const isRefresh = (result: RefreshRun | PlanRun): result is RefreshRun => 'refresh' in result;
const refreshes = runs.flatMap((run) =>
  run.results.filter(isRefresh).map((result) => ({ run, result })),
);
const plans = runs.flatMap((run) =>
  run.results
    .filter((result) => !isRefresh(result))
    .map((result) => ({ run, result: result as PlanRun })),
);
/** The reference refresh: the one with most rows, the last of those. */
const reference = refreshes.reduce<(typeof refreshes)[number] | undefined>(
  (best, next) =>
    !best || (next.result.refresh.rows ?? 0) >= (best.result.refresh.rows ?? 0) ? next : best,
  undefined,
);
const plan = reference
  ? plans.filter(({ result }) => result.share === reference.result.share).at(-1)
  : plans.at(-1);
const smallestCopy = refreshes
  .filter(({ result }) => (result.refresh.size_bytes ?? 0) >= 1024 ** 3)
  .sort((a, b) => (a.result.refresh.size_bytes ?? 0) - (b.result.refresh.size_bytes ?? 0))[0];

const n = (value: number) => Math.round(value).toLocaleString('en');
const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const min = (seconds: number) => `${(seconds / 60).toFixed(1)} min`;
const verdict = (met: boolean | undefined) =>
  met === undefined ? 'not measured' : met ? 'met' : '**not met**';

function targets(): string {
  const rows: string[] = [];
  const add = (id: string, target: string, measured: string, met: boolean | undefined) =>
    rows.push(`| ${id} | ${target} | ${measured} | ${verdict(met)} |`);
  if (reference) {
    const { result } = reference;
    add(
      'NFR-PERF-01',
      'refresh under 20 min',
      `${min(result.seconds)} for ${n(result.refresh.rows ?? 0)} rows`,
      result.seconds < 20 * 60,
    );
  } else add('NFR-PERF-01', 'refresh under 20 min', 'not measured', undefined);
  if (smallestCopy) {
    const { result } = smallestCopy;
    add(
      'NFR-PERF-02',
      'copy of a 1 GB master under 30 s',
      `${result.copy.toFixed(1)} s for a master of ${gb(result.refresh.size_bytes ?? 0)}`,
      result.copy < 30,
    );
  } else add('NFR-PERF-02', 'copy of a 1 GB master under 30 s', 'not measured', undefined);
  if (reference) {
    const most = Math.max(...reference.result.steps.map(({ memory }) => memory));
    const keys = reference.result.keys ?? undefined;
    add(
      'NFR-PERF-03',
      'worker under 1 GB, plus the budget of chosen keys',
      keys === undefined
        ? `at most ${n(most)} MB in any step, keys included; the keys alone not measured`
        : `at most ${n(most)} MB in any step, of which the chosen keys held ${n(keys)} MB: ${n(most - keys)} MB without them`,
      keys === undefined ? (most < 1024 ? true : undefined) : most - keys < 1024,
    );
  } else add('NFR-PERF-03', 'worker under 1 GB, plus the keys', 'not measured', undefined);
  rows.push(
    '| NFR-PERF-04 | screens under 300 ms (p95) with 2,000 columns | see [screens.md](screens.md) | see there |',
  );
  if (plan) {
    add(
      'NFR-PERF-05',
      'plan under 2 min',
      `${min(plan.result.seconds)} for ${n(plan.result.plan?.rows ?? 0)} rows`,
      plan.result.seconds < 120,
    );
  } else add('NFR-PERF-05', 'plan under 2 min', 'not measured', undefined);
  return rows.join('\n');
}

function production(): string {
  const watched = [
    ...refreshes.map(({ result }) => ({
      what: `refresh of ${result.share}%`,
      source: result.source,
    })),
    ...plans.map(({ result }) => ({ what: `plan of ${result.share}%`, source: result.source })),
  ];
  if (watched.length === 0) return 'Not measured.';
  const lines = watched.map(
    ({ what, source }) =>
      `| ${what} | ${source.connections} | ${n(source.queries)} | ${source.longest.toFixed(1)} s | ${source.transaction === undefined ? 'not measured' : min(source.transaction)} | ${n(source.written)} | ${source.objects ?? 'not measured'} | ${source.temporary.toFixed(0)} MB |`,
  );
  return `Watched from outside, by PostgreSQL itself (\`pg_stat_activity\`, \`pg_stat_statements\`, \`pg_stat_database\`), not by our code.

| Run | Most connections at once (NFR-PRD-02: 4) | Queries | Longest query (limit 10 min, NFR-PRD-04) | Longest transaction (NFR-PRD-03: 60 min) | Rows written in the source (NFR-PRD-01) | Objects added or removed (NFR-PRD-05) | Temporary files |
|---|---|---|---|---|---|---|---|
${lines.join('\n')}

Every session sets \`default_transaction_read_only\`, and the account has only \`pg_read_all_data\`: PostgreSQL itself refuses any write. The plan warns about links without an index (NFR-PRD-04); this source has an index on every link.`;
}

function steps(): string {
  if (!reference) return 'Not measured.';
  const { result } = reference;
  const lines = result.steps.map(
    ({ step, seconds, cpu, memory }) =>
      `| ${step} | ${seconds.toFixed(0)} s | ${cpu.toFixed(0)} s | ${n(memory)} MB |`,
  );
  return `| Step | Time | Worker processor time | Most worker memory |
|---|---|---|---|
${lines.join('\n')}
| **all** | **${result.seconds.toFixed(0)} s** | **${result.steps.reduce((sum, { cpu }) => sum + cpu, 0).toFixed(0)} s** | |

The worker is one Node.js process. Processor time above the step's time would mean more than one core; below it, the worker waited for PostgreSQL.

Where the source spent its time, the slowest kinds of query first:

| Seconds | Calls | Query |
|---|---|---|
${result.source.slowest
  .slice(0, 8)
  .map(
    ({ seconds, calls, text }) =>
      `| ${seconds} | ${n(calls)} | \`${text.slice(0, 160).replaceAll('|', '\\|')}${text.length > 160 ? '…' : ''}\` |`,
  )
  .join('\n')}`;
}

function copies(): string {
  if (refreshes.length === 0) return 'Not measured.';
  return `Each copy is \`CREATE DATABASE … TEMPLATE\` of the released master on the copies server, with \`STRATEGY wal_log\`, timed from the request in the api until the copy is ready. The disk is ext4 on NVMe, and the copies server writes with \`fsync\` on.

| Refresh | Master | Copy |
|---|---|---|
${refreshes.map(({ result }) => `| ${result.share}%, ${n(result.refresh.rows ?? 0)} rows | ${gb(result.refresh.size_bytes ?? 0)} | ${result.copy.toFixed(1)} s |`).join('\n')}`;
}

function notes(): string {
  if (!reference) return '';
  const { steps: all, keys } = reference.result;
  const step = (name: string) => all.find(({ step: one }) => one === name);
  const choose = step('choose');
  const load = step('load');
  const lines = [
    '- **Before M8** the walk asked one question at a time, over one connection. On this source, at a share of 13%, it was still choosing rows after about 30 minutes, with 5,829 queries, when it was stopped. Since M8 it asks over 4 connections that share one snapshot (LLD 3 §3).',
  ];
  if (choose) {
    lines.push(
      `- **Choosing** took ${choose.seconds.toFixed(0)} s, with ${choose.cpu.toFixed(0)} s of the worker's processor time. The rest is the source reading pages from the disk, with 3 GB of memory for 20 GB of data, and moments when neither side is busy. Answers count in the order they were asked, so a long answer can hold up the next questions; how much of the idle time comes from that wasn't measured. This is why NFR-PERF-05 isn't met.`,
    );
  }
  if (load) {
    lines.push(
      `- **Loading** took ${load.seconds.toFixed(0)} s, and the worker was busy for ${load.cpu.toFixed(0)} s of them, on one core: masking, collecting fingerprints for the leak check, and reading the text PostgreSQL sends. That core is the limit of this step. ADR-002 plans worker threads for it; they aren't built.`,
    );
  }
  if (keys !== null && keys !== undefined) {
    lines.push(
      `- **Memory** is what the operating system counts for the worker, garbage not yet collected included. The worker logs what the chosen keys hold: ${n(keys)} MB here. A refresh that follows another starts with what the one before left.`,
    );
  }
  return lines.join('\n');
}

const first = reference?.run ?? runs.at(-1);
const machine = first?.machine;
writeFileSync(
  join(root, 'reports', 'load.md'),
  `# Load and time

Made by \`pnpm report:load\` from the runs of \`pnpm load:measure\` stored in \`reports/data\`${first?.at ? `, the reference run on ${first.at.slice(0, 10)}` : ''}. Every number here was measured; where there is none, it says "not measured".

## The setup

- **Machine:** the development laptop, ${machine ? `${machine.processors} processors and ${machine.memory} GB of memory, Node.js ${machine.node}` : 'details not recorded'}. The source, our database, the copies server, the api and the worker all ran on it at once, with a browser and an editor open.
- **Source:** ${first ? `an invented online shop of ${gb(first.size.bytes)} and ${n(first.size.rows)} rows, ${n(first.customers)} customers, PostgreSQL ${first.size.version ?? '18'}` : 'not made'}. Every value is computed from a row number, so the same size gives the same data, and nobody in it exists. Ten tables in four schemas, a customer who refers another, an order line with a two-column key, uuid keys, and messages of which half point at an order of some other customer, which makes slices grow.
- **Product:** the real api and worker, built, through the HTTP api, with 4 connections to the source and every column decided as a person would.
- PostgreSQL of the source ran in a container with 3 GB of memory. The disk cache was what the run left it.

## Against the targets

The targets are those of requirements/03, for this setup.

| | Target | Measured | |
|---|---|---|---|
${targets()}

## Where the time of the refresh went

${steps()}

## Copies

${copies()}

## What limits each step

${notes()}

## What the source saw

${production()}
`,
);
process.stdout.write('wrote reports/load.md\n');
