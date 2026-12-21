// `pnpm leak:check`: runs Decoyline beside the canary source, from reading it to handing out
// copies, kills the worker at every step of a refresh, and searches everything that was written
// (tech spec §6): copies, unfinished masters, files of the copies server, logs, our database.
// The api runs beside it: its answers and the metrics of both are searched too.
// Needs `pnpm build` first.

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  canariesFor,
  DEFAULT_MAJOR,
  searchDatabase,
  PG_TOOLS,
  searchText,
  startCopiesServer,
  startPostgres,
  startSampleSource,
  urlFor,
  withClient,
} from '@decoyline/testing';
import type { Finding, TestPostgres } from '@decoyline/testing';

import {
  addLink,
  connectPool,
  decideColumns,
  RequestError,
  requestPlan,
  requestRefresh,
  saveSlice,
} from '../packages/db/src/index.ts';
import { discover } from '../packages/engine/src/discover.ts';
import type { LeakReport } from '../packages/engine/src/check/index.ts';
import type { ColumnRule } from '../packages/engine/src/mask/index.ts';
import { columnId } from '../packages/engine/src/plan/index.ts';
import type { Copy } from '../packages/contracts/src/index.ts';
import type { Plan, SliceRules } from '../packages/engine/src/plan/index.ts';
import { quoteIdent, sql } from '../packages/engine/src/sql/index.ts';
import { withSource } from '../packages/engine/src/structure/index.ts';
import { MASK_KEY, maskEverything } from '../packages/engine/test/mask-support.ts';
import { addressOf } from '../packages/engine/test/support.ts';
import { sealRowKeys } from '../packages/runtime/src/index.ts';
import { ApiClient } from './api-client.ts';

const NOT_COVERED = [
  'canaries that can’t be told from chance: booleans, single characters, smallint',
  'other versions of PostgreSQL than 18: `pnpm test:integration:all` runs them',
];

const say = (line: string) => process.stdout.write(`${line}\n`);

interface Run {
  output: string;
  exitCode: number | null;
}

interface Running {
  child: ChildProcess;
  /** What it has written so far. */
  soFar: () => string;
  ended: Promise<Run>;
}

function startProcess(
  script: string,
  environment: Record<string, string>,
  parameters: string[] = [],
): Running {
  const child = spawn(process.execPath, [script, ...parameters], {
    // Only what is listed here, so that no setting of this machine changes the result.
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...environment },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const ended = new Promise<Run>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (exitCode) => {
      resolve({ output, exitCode });
    });
  });
  return { child, soFar: () => output, ended };
}

/** Runs one of our processes; `during` works while it is up, then it is asked to stop. */
async function runProcess(
  script: string,
  environment: Record<string, string>,
  during?: () => Promise<void>,
  parameters: string[] = [],
): Promise<Run> {
  const { child, ended } = startProcess(script, environment, parameters);
  if (during) {
    try {
      await during();
    } finally {
      child.kill('SIGTERM');
    }
  }
  return ended;
}

const API = 'http://127.0.0.1:4198';
const API_METRICS = 'http://127.0.0.1:4197';
const WORKER_METRICS = 'http://127.0.0.1:4196';

const portOf = (url: string) => new URL(url).port;

/** Also the worker is ready only after it has tidied up what another one left. */
const waitUntilReady = (url: string) =>
  waitFor(`${url}/readyz`, 20, async () => {
    const answer = await fetch(`${url}/readyz`).catch(() => undefined);
    return answer?.ok ? true : undefined;
  });

/** The metrics of a process, once they hold what they should: empty ones would prove nothing. */
async function metricsOf(url: string, expected: readonly string[]): Promise<string> {
  const text = await (await fetch(`${url}/metrics`)).text();
  const missing = expected.filter((name) => !text.includes(name));
  if (missing.length > 0) throw new Error(`no metric ${missing.join(', ')} from ${url}`);
  return text;
}

type Api = ReturnType<typeof connectPool>;

interface By {
  sourceId: string;
  personId: string;
}

/** The canary customer is always in the slice. */
const SLICE = {
  root: { schema: 'crm', name: 'customers' },
  share: 10,
  alwaysInclude: [['873645129']],
  links: [
    {
      child: { schema: 'crm', name: 'attachments' },
      parent: { schema: 'crm', name: 'customers' },
      childColumns: ['subject_id'],
      parentColumns: ['id'],
      onlyWhen: { column: 'subject_type', equals: 'Customer' },
      declared: false,
      mode: null,
    },
  ],
} satisfies Omit<SliceRules, 'columns' | 'objects'>;

const readSample = <T>(work: Parameters<typeof withSource<T>>[1]) =>
  withSource(addressOf(source.readerUrl), work);

/** Every column that can be masked is masked. Only what has no fake and joins tables is kept. */
const strictRules = async (): Promise<Map<string, ColumnRule>> => {
  const { tables, links } = await readSample((session) =>
    discover(session, { fingerprintKey: MASK_KEY, today: '2026-12-20' }),
  );
  return maskEverything({ tables, links: [...links, ...SLICE.links] });
};

/** Adds the source as a person does. The api asks the worker to read it. */
async function addSource(client: ApiClient, pool: Api): Promise<By> {
  const reader = new URL(source.readerUrl);
  const { person } = await client.send<{ person: { id: string } }>('GET', '/v1/session');
  const { id: sourceId } = await client.send<{ id: string }>('POST', '/v1/sources', {
    name: 'shop',
    host: reader.hostname,
    port: Number(reader.port),
    database: reader.pathname.slice(1),
    username: reader.username,
    password: reader.password,
    tls_mode: 'disable',
  });
  const read = await waitFor('the reading', 30, async () => {
    const { rows } = await pool.query<{ error: { code: string } | null }>(
      'SELECT read_error AS error FROM sources WHERE id = $1 AND checked_at IS NOT NULL',
      [sourceId],
    );
    return rows[0];
  });
  if (read.error) throw new Error(`the source was not read: ${read.error.code}`);
  return { sourceId, personId: person.id };
}

async function waitFor<T>(
  what: string,
  seconds: number,
  look: () => Promise<T | undefined>,
): Promise<T> {
  for (const end = performance.now() + seconds * 1000; performance.now() < end;) {
    const found = await look();
    if (found !== undefined) return found;
    await sleep(50);
  }
  throw new Error(`waited ${seconds} seconds for ${what}`);
}

/** Also proves that there was something to leak: canary columns recognised by their values. */
async function describeReading(pool: Api): Promise<string> {
  const { rows } = await pool.query<Record<'columns' | 'recognised' | 'objects' | 'open', number>>(
    `SELECT (SELECT count(*) FROM source_columns)::integer AS columns,
            (SELECT count(*) FROM source_columns WHERE reason LIKE '% of %')::integer AS recognised,
            (SELECT count(*) FROM source_objects)::integer AS objects,
            (SELECT count(*) FROM column_rules WHERE state <> 'needs_review')::integer AS open`,
  );
  const counts = rows[0];
  if (!counts || counts.columns < 100 || counts.recognised < 5 || counts.objects < 20) {
    throw new Error('the reading found less than the canary source holds');
  }
  if (counts.open > 0) throw new Error('a column was opened without a decision');
  return `${counts.columns} columns, all waiting for review, and ${counts.objects} definitions`;
}

interface Column {
  id: string;
  type: string;
  schema: string;
  table: string;
  name: string;
}

const columnsOf = async (pool: Api): Promise<Column[]> =>
  (
    await pool.query<Column>(
      `SELECT c.id, c.type_name AS type, t.schema_name AS schema, t.table_name AS "table",
              c.column_name AS name
       FROM source_columns c JOIN source_tables t ON t.id = c.table_id
       WHERE c.problem IS NULL AND NOT c.generated`,
    )
  ).rows;

async function decide(pool: Api, by: By, rules: ReadonlyMap<string, ColumnRule>): Promise<void> {
  const columns = await columnsOf(pool);
  await decideColumns(
    pool,
    by,
    columns.flatMap(({ id, type, schema, table, name }) => {
      const rule = rules.get(columnId(schema, table, name));
      if (!rule) return [];
      const { state, maskKind, options } = rule;
      // Only where it must be: a reason also tells the product's check to expect patterns.
      const reason = state === 'kept' ? 'leak:check' : null;
      return { columnId: id, forType: type, state, maskKind, options, reason };
    }),
  );
}

async function chooseSlice(pool: Api, by: By, publicKey: Buffer): Promise<void> {
  const { rows: tables } = await pool.query<{ id: string; name: string }>(
    "SELECT id, table_name AS name FROM source_tables WHERE table_name IN ('customers', 'attachments')",
  );
  const table = (name: string) => tables.find((one) => one.name === name)?.id ?? '';
  const root = table('customers');
  const keys = SLICE.alwaysInclude;
  await saveSlice(pool, by, {
    rootTableId: root,
    share: SLICE.share,
    rowLimit: 1_000_000,
    alwaysInclude: {
      sealed: await sealRowKeys(publicKey, keys, { sourceId: by.sourceId, tableId: root }),
      count: keys.length,
      width: keys[0]?.length ?? 1,
    },
  });
  await addLink(pool, by, {
    childTableId: table('attachments'),
    childColumns: ['subject_id'],
    parentTableId: root,
    parentColumns: ['id'],
    onlyWhen: { column: 'subject_type', equals: 'Customer' },
  });
}

/** One plan with every column kept, the worst case, and one with every column masked. */
async function planSlices(pool: Api, by: By, strict: Map<string, ColumnRule>): Promise<void> {
  const columns = await columnsOf(pool);
  await decideColumns(
    pool,
    by,
    columns.map(({ id, type }) => ({
      columnId: id,
      forType: type,
      state: 'kept',
      reason: 'leak:check',
    })),
  );
  const kept = await finishedPlan(pool, by.sourceId);
  say(
    `  ok    the worker planned a slice: ${kept.rows} rows in ${kept.tables.length} tables, the canary's included`,
  );
  await decide(pool, by, strict);
  const masked = await finishedPlan(pool, by.sourceId);
  if (masked.problems[0]) throw new Error(`the masks don't work: ${masked.problems[0].message}`);
  const count = [...strict.values()].filter(({ state }) => state === 'masked').length;
  say(`  ok    the worker planned it with ${count} masked columns`);
}

async function finishedPlan(pool: Api, sourceId: string): Promise<Plan> {
  const planId = await requestPlan(pool, sourceId);
  const { error, result } = await waitFor('a plan', 30, async () => {
    const { rows } = await pool.query<{ error: string | null; result: Plan | null }>(
      'SELECT error, result FROM plans WHERE id = $1 AND finished_at IS NOT NULL',
      [planId],
    );
    return rows[0];
  });
  if (!result) throw new Error(`no plan was made: ${String(error)}`);
  if (result.rows < 100) throw new Error('the plan has fewer rows than the source holds');
  if (result.warnings.some(({ code }) => code === 'always_include_missing')) {
    throw new Error('the plan did not find the canary customer');
  }
  return result;
}

/** After a crash, the next worker must first end the refresh of the one before. */
const askForRefresh = (pool: Api, by: By): Promise<string> =>
  waitFor('the end of the last refresh', 60, async () => {
    try {
      return await requestRefresh(pool, by);
    } catch (error) {
      if (error instanceof RequestError && error.code === 'refresh_running') return undefined;
      throw error;
    }
  });

interface Refreshed {
  state: string;
  step: string;
  error: string | null;
  report: LeakReport | null;
}

const ended = (pool: Api, id: string) =>
  waitFor('a refresh', 120, async () => {
    const { rows } = await pool.query<Refreshed>(
      `SELECT r.state, r.step, r.error_message AS error, c.report
       FROM refreshes r LEFT JOIN checks c ON c.refresh_id = r.id
       WHERE r.id = $1 AND r.finished_at IS NOT NULL`,
      [id],
    );
    return rows[0];
  });

async function released(pool: Api, by: By): Promise<LeakReport> {
  const { state, step, error, report } = await ended(pool, await askForRefresh(pool, by));
  if (state !== 'released' || !report) {
    const places = report?.findings.map(({ place, message }) => `${place}: ${message}`) ?? [];
    throw new Error(`the refresh ended at ${step}: ${[String(error), ...places].join('\n')}`);
  }
  return report;
}

const onCopies = async (text: string): Promise<string[]> =>
  withClient(copies.adminUrl, async (admin) => {
    return (await admin.query<{ name: string }>(text)).rows.map(({ name }) => name);
  });

/** Opens a database nobody may open, as the superuser of this throwaway server. */
async function searchCopiesDatabase(name: string): Promise<Finding[]> {
  await withClient(copies.adminUrl, (admin) =>
    admin.query(sql`ALTER DATABASE ${quoteIdent(name)} WITH ALLOW_CONNECTIONS true`),
  );
  return withClient(urlFor(copies.adminUrl, { database: name }), searchDatabase);
}

/** A copy as a developer gets it, searched as a superuser, who sees everything in it. */
async function searchNewCopy(client: ApiClient, by: By, name: string): Promise<Finding[]> {
  const copy = await client.send<Copy>('POST', `/v1/sources/${by.sourceId}/copies?wait=60`, {
    name,
  });
  if (copy.state !== 'ready') throw new Error(`no copy was made: ${String(copy.why)}`);
  const { database, user, password = '' } = copy.connection;
  await withClient(urlFor(copies.adminUrl, { database, user, password }), async (reader) => {
    const { rows } = await reader.query<{ count: number }>(
      'SELECT count(*)::integer FROM crm.customers',
    );
    if (!rows[0]?.count) throw new Error('the copy is empty');
  });
  return searchCopiesDatabase(database);
}

/** Every answer the api can give about what is there now. */
async function searchAnswers(client: ApiClient, pool: Api): Promise<number> {
  const ids = async (text: string) =>
    (await pool.query<{ id: string }>(text)).rows.map(({ id }) => id);
  const calls = await client.readEverything({
    source: await ids('SELECT id FROM sources'),
    column: await ids('SELECT id FROM source_columns'),
    plan: await ids('SELECT id FROM plans'),
    refresh: await ids('SELECT id FROM refreshes'),
    copy: await ids('SELECT id FROM copies'),
  });
  // Names of tables are no secret here, and prove that there was something to search.
  if (!client.answers.some((text) => text.includes('crm.attachments'))) {
    throw new Error('the api answered nothing about the source');
  }
  return calls;
}

/** Every text canary has this in it, so one search finds them all. */
const TEXT_CANARY = 'CANARY-';

/** Also finds what was deleted again: in the transaction log, or in pages of dropped tables. */
async function requireCleanFiles(name: string, server: TestPostgres): Promise<void> {
  const files = await server.filesWith(TEXT_CANARY);
  if (files.length > 0) throw new Error(`original values found in the files of ${name}`);
  say(`  ok    files of ${name}, its transaction log included: no original value found`);
}

/** Where the worker is killed: a step of the refresh, and milliseconds after it began. */
const CRASHES = [
  ['connect', 0],
  ['choose', 0],
  ['structure', 0],
  ['create', 0],
  ['load', 0],
  ['load', 40],
  ['build', 0],
  ['build', 60],
  ['check', 0],
  ['check', 40],
  ['release', 0],
] as const;

/** Kills the worker in the middle and looks at what it left, before anything cleans up. */
async function crash(
  pool: Api,
  by: By,
  startWorker: () => Running,
  [step, after]: (typeof CRASHES)[number],
): Promise<string> {
  const { child, ended: gone } = startWorker();
  const id = await askForRefresh(pool, by);
  const steps = CRASHES.map(([name]) => name);
  await waitFor(`the step ${step}`, 60, async () => {
    // Faster than waitFor asks, because a step can take a few milliseconds only.
    for (let turn = 0; turn < 20; turn += 1) {
      const { rows } = await pool.query<{ step: (typeof steps)[number] | null }>(
        'SELECT step FROM refreshes WHERE id = $1',
        [id],
      );
      const now = rows[0]?.step;
      if (now && steps.indexOf(now) >= steps.indexOf(step)) return true;
    }
    return undefined;
  });
  await sleep(after);
  child.kill('SIGKILL');
  const { output } = await gone;

  const open = await onCopies(
    `SELECT datname::text AS name FROM pg_database
     WHERE datname ~ '^dl_' AND datallowconn AND has_database_privilege('public', oid, 'CONNECT')`,
  );
  if (open.length > 0) throw new Error(`a crash at ${step} left a database that anyone can open`);
  const { rows } = await pool.query<{ state: string; master: string }>(
    'SELECT state, master_name AS master FROM refreshes WHERE id = $1',
    [id],
  );
  const master = rows[0]?.master ?? '';
  const [left] = await onCopies(
    `SELECT datname::text AS name FROM pg_database WHERE datname = '${master}'`,
  );
  if (left !== undefined) {
    const findings = await searchCopiesDatabase(left);
    for (const { canary, place } of findings) say(`  LEAK  ${canary} in ${place}`);
    if (findings.length > 0) throw new Error(`a crash at ${step} left an original value`);
  }
  for (const { canary } of searchText(output, 'log')) throw new Error(`the log holds ${canary}`);
  const what = left === undefined ? 'no master' : 'an unfinished master, closed and clean';
  return rows[0]?.state === 'released' ? 'a released master' : what;
}

function requireClean(place: string, findings: Finding[]): void {
  for (const { canary, place: where } of findings) say(`  LEAK  ${canary} in ${where}`);
  if (findings.length > 0) throw new Error(`original values found in ${place}`);
  say(`  ok    ${place}: no original value found`);
}

function requireExit(name: string, { exitCode, output }: Run): string {
  if (exitCode !== 0) throw new Error(`${name} ended with ${String(exitCode)}:\n${output}`);
  if (output === '') throw new Error(`${name} logged nothing, so there was nothing to search`);
  return output;
}

const [source, copies, meta, secrets] = await Promise.all([
  startSampleSource(),
  startCopiesServer(),
  startPostgres({ database: 'decoyline' }),
  mkdtemp(join(tmpdir(), 'decoyline-leak-check-')),
]);
try {
  say('leak:check\n');

  say('The search itself');
  const inSource = await withClient(source.adminUrl, (admin) => searchDatabase(admin));
  const found = new Set(inSource.map(({ canary }) => canary));
  const expected = canariesFor(DEFAULT_MAJOR);
  const missed = expected.filter(({ id }) => !found.has(id));
  if (missed.length > 0) throw new Error(`not found: ${missed.map(({ id }) => id).join(', ')}`);
  say(`  ok    finds all ${expected.length} canaries in the sample source`);
  if ((await source.filesWith(TEXT_CANARY)).length === 0) {
    throw new Error('the search of files finds nothing in the source either');
  }
  say('  ok    finds canaries in the files of the source');
  // An export that somebody once made: each customer's email, in a text nobody expects it in.
  await withClient(source.adminUrl, (admin) =>
    admin.query(`
      CREATE TABLE crm.exports (
        id integer PRIMARY KEY, customer_id bigint NOT NULL REFERENCES crm.customers, line text);
      INSERT INTO crm.exports
        SELECT row_number() OVER (), id, 'sent to ' || email FROM crm.customers;
      GRANT SELECT ON crm.exports TO decoyline_reader`),
  );

  say('\nFrom the source to a copy');
  const passwords = { api: 'api_test', worker: 'worker_test' };
  const migrated = await runProcess('packages/db/src/cli/migrate.ts', {
    DATABASE_MIGRATE_URL: meta.adminUrl,
    DATABASE_API_PASSWORD: passwords.api,
    DATABASE_WORKER_PASSWORD: passwords.worker,
  });
  const keyFile = join(secrets, 'seal.key');
  const created = await runProcess('packages/runtime/src/cli/create-keys.ts', {}, undefined, [
    keyFile,
  ]);
  const publicKey = Buffer.from(
    requireExit('the key command', created).trim().replace('SEAL_PUBLIC_KEY=', ''),
    'base64',
  );
  const api = startProcess('apps/api/dist/main.js', {
    DATABASE_URL: urlFor(meta.adminUrl, { user: 'decoyline_api', password: passwords.api }),
    SEAL_PUBLIC_KEY: publicKey.toString('base64'),
    PUBLIC_URL: API,
    COPIES_PUBLIC_HOST: '127.0.0.1',
    PORT: portOf(API),
    METRICS_PORT: portOf(API_METRICS),
    LOG_LEVEL: 'trace',
  });
  const workerSettings = {
    DATABASE_URL: urlFor(meta.adminUrl, { user: 'decoyline_worker', password: passwords.worker }),
    SEAL_PRIVATE_KEY_FILE: keyFile,
    COPIES_URL: copies.workerUrl,
    COPIES_DISK_GB: '100',
    PG_TOOLS_DIR: PG_TOOLS,
    METRICS_PORT: portOf(WORKER_METRICS),
    LOG_LEVEL: 'trace',
  };
  const startWorker = () => startProcess('apps/worker/dist/main.js', workerSettings);
  const duringWorker = (work: () => Promise<void>) =>
    runProcess('apps/worker/dist/main.js', workerSettings, work);
  const pool = connectPool(
    urlFor(meta.adminUrl, { user: 'decoyline_api', password: passwords.api }),
    { max: 2, onIdleError: () => undefined },
  );
  try {
    await waitUntilReady(API);
    const client = await ApiClient.asFirstAdmin(API, api.soFar());
    say('  ok    the api is ready, and its first admin is signed in');
    const strict = await strictRules();
    let by: By = { sourceId: '', personId: '' };
    const reports: LeakReport[] = [];
    const worker = await duringWorker(async () => {
      await waitUntilReady(WORKER_METRICS);
      by = await addSource(client, pool);
      say(`  ok    the worker read the source: ${await describeReading(pool)}`);
      await chooseSlice(pool, by, publicKey);
      await planSlices(pool, by, strict);
      const report = await released(pool, by);
      reports.push(report);
      say(
        `  ok    the worker released a master: ${report.rows} rows, ${report.values} texts checked`,
      );
      requireClean('a copy', await searchNewCopy(client, by, 'clean'));
      const metrics = await metricsOf(WORKER_METRICS, [
        'decoyline_refresh_step_seconds_count{step="release"} 1',
        `decoyline_waiting_decisions{source="${by.sourceId}"`,
        'decoyline_copies_disk_used_bytes ',
      ]);
      requireClean('metrics of the worker', searchText(metrics, 'metrics'));
    });
    await requireCleanFiles('the copies server', copies);
    for (const [name, text] of [
      ['log of the migration command', requireExit('the migration command', migrated)],
      ['log of the worker', requireExit('the worker', worker)],
      ['report of the check', JSON.stringify(reports)],
    ] as const) {
      requireClean(name, searchText(text, name));
    }

    say('\nA worker that is killed');
    for (const place of CRASHES) {
      const left = await crash(pool, by, startWorker, place);
      say(`  ok    ${place[0]}, after ${place[1]} ms: left ${left}`);
    }
    const last = await duringWorker(async () => {
      await released(pool, by);
      requireClean('a copy made after all crashes', await searchNewCopy(client, by, 'after'));
      const masters = await waitFor('the worker to tidy up', 60, async () => {
        const names = await onCopies(
          "SELECT datname::text AS name FROM pg_database WHERE datname ~ '^dl_[mr]_'",
        );
        return names.length <= 2 ? names : undefined;
      });
      say(`  ok    nothing is left of them: ${masters.length} masters, the last two`);
    });
    requireClean('log of the last worker', searchText(requireExit('the worker', last), 'log'));
    await requireCleanFiles('the copies server', copies);
    for (const [name, server] of [
      ['log of our database server', meta],
      ['log of the copies server', copies],
    ] as const) {
      requireClean(name, searchText(await server.logs(), name));
    }
    requireClean('our database', await withClient(meta.adminUrl, searchDatabase));
    await requireCleanFiles('our database server', meta);

    const calls = await searchAnswers(client, pool);
    requireClean(`${calls} answers of the api`, searchText(client.answers.join('\n'), 'answers'));
    const times = await metricsOf(API_METRICS, ['route="/v1/columns/:id/history",status="200"']);
    requireClean('metrics of the api', searchText(times, 'metrics'));

    say('\nThe checks can fail');
    const open = (table: string, name: string) =>
      new Map(strict).set(columnId('crm', table, name), {
        state: 'kept',
        maskKind: null,
        options: {},
        forType: 'text',
      });
    const failing = await duringWorker(async () => {
      await decide(pool, by, open('exports', 'line'));
      const { state, report } = await ended(pool, await askForRefresh(pool, by));
      const places = report?.findings.map(({ place }) => place) ?? [];
      if (state !== 'failed' || places.join() !== 'crm.exports.line') {
        throw new Error('the product did not notice originals in a kept column');
      }
      say('  ok    the product refuses a master with originals in a kept column');

      await decide(pool, by, open('attachments', 'file_name'));
      await released(pool, by);
      const findings = await searchNewCopy(client, by, 'leaking');
      const inTable = findings.filter(({ place }) => !place.startsWith('pg_'));
      if (inTable.map(({ place }) => place).join() !== 'crm.attachments.file_name') {
        throw new Error('one unmasked column was not noticed in a copy');
      }
      if ((await copies.filesWith(TEXT_CANARY)).length === 0) {
        throw new Error('one unmasked column was not noticed in the files of the copies server');
      }
      say('  ok    this search notices one column that isn’t masked, in a copy and in the files');
    });
    requireExit('the worker', failing);
    await withClient(meta.adminUrl, async (admin) => {
      await admin.query(
        `INSERT INTO history (source_id, action, subject)
         VALUES ($1, 'test.planted', 'CANARY-text-0110')`,
        [by.sourceId],
      );
      const planted = await searchDatabase(admin);
      if (!planted.some(({ place }) => place === 'public.history.subject')) {
        throw new Error('a value planted in our database was not noticed');
      }
    });
    say('  ok    this search notices a value planted in our database');
    client.answers.length = 0;
    await searchAnswers(client, pool);
    // The report of the refused refresh is among them: it must name places, not values.
    const inAnswers = searchText(client.answers.join('\n'), 'answers').map(({ canary }) => canary);
    if (inAnswers.length !== 1 || !inAnswers[0]?.endsWith('text-0110')) {
      throw new Error(`expected the planted value in the answers, found: ${inAnswers.join(', ')}`);
    }
    say('  ok    this search notices that value in the answers of the api, and only that one');

    api.child.kill('SIGTERM');
    const log = requireExit('the api', await api.ended);
    requireClean('log of the api', searchText(log, 'log'));
  } finally {
    api.child.kill('SIGKILL');
    await pool.end();
  }

  say('\nNOT COVERED by this result:');
  for (const part of NOT_COVERED) say(`  --    ${part}`);
} catch (error) {
  say(`\nleak:check FAILED: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
} finally {
  await Promise.all([source.stop(), copies.stop(), meta.stop(), rm(secrets, { recursive: true })]);
}
