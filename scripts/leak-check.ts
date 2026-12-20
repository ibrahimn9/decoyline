// `pnpm leak:check`: runs what exists of Decoyline beside the canary source, then searches
// everything it wrote (tech spec §6). Needs `pnpm build` first.
//
// TODO(M5): this covers reading a source, planning a slice, and masking the rows of that slice. There
// is no refresh yet, so a clean result says nothing about copies. Each milestone moves its line out
// of NOT_COVERED by running that part here; M5 adds the full pipeline and the crashes.

import { spawn } from 'node:child_process';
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
import type { Finding } from '@decoyline/testing';

import {
  addLink,
  connectPool,
  decideColumns,
  requestPlan,
  requestSourceRead,
  saveSlice,
} from '../packages/db/src/index.ts';
import { discover } from '../packages/engine/src/discover.ts';
import type { ColumnRule } from '../packages/engine/src/mask/index.ts';
import { columnId } from '../packages/engine/src/plan/index.ts';
import type { Plan, SliceRules } from '../packages/engine/src/plan/index.ts';
import { withSource } from '../packages/engine/src/structure/index.ts';
import {
  copyMasked,
  MASK_KEY,
  maskEverything,
  targetFor,
} from '../packages/engine/test/mask-support.ts';
import { addressOf } from '../packages/engine/test/support.ts';
import { sealPassword, sealRowKeys } from '../packages/runtime/src/index.ts';

const NOT_COVERED = [
  'the structure of a copy: functions, defaults, checks, views (M5)',
  'refreshes, masters, copies, the product’s own leak check, and crashes (M5)',
  'API answers with data, and metrics (M6)',
];

const say = (line: string) => process.stdout.write(`${line}\n`);

interface Run {
  output: string;
  exitCode: number | null;
}

/** Runs one of our processes; `during` works while it is up, then it is asked to stop. */
async function runProcess(
  script: string,
  environment: Record<string, string>,
  during?: () => Promise<void>,
  parameters: string[] = [],
): Promise<Run> {
  const child = spawn(process.execPath, [script, ...parameters], {
    // Only what is listed here, so that no setting of this machine changes the result.
    env: { PATH: process.env.PATH ?? '', ...environment },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const ended = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  if (during) {
    try {
      await during();
    } finally {
      child.kill('SIGTERM');
    }
  }
  return { exitCode: await ended, output };
}

async function waitForHealth(url: string): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const answer = await fetch(url).catch(() => undefined);
    if (answer?.ok) return answer.text();
    await sleep(100);
  }
  throw new Error('the api did not start: run `pnpm build` first');
}

/** What the worker did, in words, with a number for everything that could have leaked. */
interface Done {
  reading: string;
  plan: string;
  maskedPlan: string;
}

/** The slice of both plans and of the masked rows: the canary customer is always in it. */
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

/** Does what the API will do, and waits for the worker each time. */
async function useTheWorker(publicKey: Buffer, password: string): Promise<Done> {
  const pool = connectPool(urlFor(meta.adminUrl, { user: 'decoyline_api', password }), {
    max: 1,
    onIdleError: () => undefined,
  });
  try {
    const reader = new URL(source.readerUrl);
    const address = {
      host: reader.hostname,
      port: Number(reader.port),
      database: reader.pathname.slice(1),
      username: reader.username,
      tlsMode: 'disable',
      tlsAuthority: null,
    };
    const { rows: added } = await pool.query<{ id: string }>(
      `INSERT INTO sources (name, host, port, database, username, tls_mode, sealed_password)
       VALUES ('shop', $1, $2, $3, $4, $5, $6) RETURNING id`,
      [
        address.host,
        address.port,
        address.database,
        address.username,
        address.tlsMode,
        await sealPassword(publicKey, reader.password, address),
      ],
    );
    const id = added[0]?.id ?? '';
    await requestSourceRead(pool, id);
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const { rows } = await pool.query<{ error: { code: string } | null }>(
        'SELECT read_error AS error FROM sources WHERE id = $1 AND checked_at IS NOT NULL',
        [id],
      );
      if (rows[0]?.error) throw new Error(`the source was not read: ${rows[0].error.code}`);
      if (rows[0]) {
        return {
          reading: await describeReading(pool),
          ...(await planSlices(pool, publicKey, id)),
        };
      }
      await sleep(100);
    }
    throw new Error('the worker did not read the source in 30 seconds');
  } finally {
    await pool.end();
  }
}

/** Also proves that there was something to leak: canary columns recognised by their values. */
async function describeReading(pool: ReturnType<typeof connectPool>): Promise<string> {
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

/**
 * One plan with every column kept, the worst case, and one with every column masked, which tries
 * the fakes on the rules of the source. The canary customer is always included.
 */
async function planSlices(
  pool: ReturnType<typeof connectPool>,
  publicKey: Buffer,
  sourceId: string,
): Promise<Pick<Done, 'plan' | 'maskedPlan'>> {
  const person = await withClient(meta.adminUrl, (admin) =>
    admin.query<{ id: string }>(
      "INSERT INTO people (email, name) VALUES ('ada@example.com', 'Ada Example') RETURNING id",
    ),
  );
  const by = { sourceId, personId: person.rows[0]?.id ?? '' };
  const { rows: columns } = await pool.query<
    Record<'id' | 'type' | 'schema' | 'table' | 'name', string>
  >(
    `SELECT c.id, c.type_name AS type, t.schema_name AS schema, t.table_name AS "table",
            c.column_name AS name
     FROM source_columns c JOIN source_tables t ON t.id = c.table_id
     WHERE c.problem IS NULL AND NOT c.generated`,
  );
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
      sealed: await sealRowKeys(publicKey, keys, { sourceId, tableId: root }),
      count: keys.length,
    },
  });
  await addLink(pool, by, {
    childTableId: table('attachments'),
    childColumns: ['subject_id'],
    parentTableId: root,
    parentColumns: ['id'],
    onlyWhen: { column: 'subject_type', equals: 'Customer' },
  });
  const kept = await finishedPlan(pool, sourceId);

  const rules = await strictRules();
  await decideColumns(
    pool,
    by,
    columns.flatMap(({ id, type, schema, table: tableName, name }) => {
      const rule = rules.get(columnId(schema, tableName, name));
      if (!rule) return [];
      const { state, maskKind, options } = rule;
      return { columnId: id, forType: type, state, maskKind, options, reason: 'leak:check' };
    }),
  );
  const masked = await finishedPlan(pool, sourceId);
  if (masked.problems[0]) throw new Error(`the masks don't work: ${masked.problems[0].message}`);
  const count = [...rules.values()].filter(({ state }) => state === 'masked').length;
  return {
    plan: `${kept.rows} rows chosen in ${kept.tables.length} tables, the canary's included`,
    maskedPlan: `${count} masked columns, their fakes tried on the source's own rules`,
  };
}

async function finishedPlan(pool: ReturnType<typeof connectPool>, sourceId: string): Promise<Plan> {
  const planId = await requestPlan(pool, sourceId);
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const { rows } = await pool.query<{ error: string | null; result: Plan | null }>(
      'SELECT error, result FROM plans WHERE id = $1 AND finished_at IS NOT NULL',
      [planId],
    );
    if (rows[0]) {
      const { error, result } = rows[0];
      if (!result) throw new Error(`no plan was made: ${String(error)}`);
      if (result.rows < 100) throw new Error('the plan has fewer rows than the source holds');
      if (result.warnings.some(({ code }) => code === 'always_include_missing')) {
        throw new Error('the plan did not find the canary customer');
      }
      return result;
    }
    await sleep(100);
  }
  throw new Error('the worker did not make a plan in 30 seconds');
}

/**
 * Masks the slice with the code that a refresh will use and writes it to a scratch database. Says
 * how many rows there are and what the search finds in them.
 */
async function maskTheSlice(
  target: string,
  schema: string,
  rules: Map<string, ColumnRule>,
): Promise<{ rows: number; findings: Finding[] }> {
  return readSample((session) =>
    withClient(target, async (client) => {
      const { copied } = await copyMasked(session, client, {
        rules: SLICE,
        decide: () => rules,
        schema,
      });
      const findings = await searchDatabase(client);
      return {
        rows: copied.reduce((sum, { rows }) => sum + rows, 0),
        // The scratch database is made from the source, so only the new schema counts.
        findings: findings.filter(({ place }) => place.startsWith(`${schema}.`)),
      };
    }),
  );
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
  say('leak:check, as far as M4 goes\n');

  say('The search itself');
  const inSource = await withClient(source.adminUrl, (admin) => searchDatabase(admin));
  const found = new Set(inSource.map(({ canary }) => canary));
  const expected = canariesFor(DEFAULT_MAJOR);
  const missed = expected.filter(({ id }) => !found.has(id));
  if (missed.length > 0) throw new Error(`not found: ${missed.map(({ id }) => id).join(', ')}`);
  say(`  ok    finds all ${expected.length} canaries in the sample source`);

  say('\nWhat exists of Decoyline');
  const passwords = { api: 'api_test', worker: 'worker_test' };
  const migrated = await runProcess('packages/db/src/cli/migrate.ts', {
    DATABASE_MIGRATE_URL: meta.adminUrl,
    DATABASE_API_PASSWORD: passwords.api,
    DATABASE_WORKER_PASSWORD: passwords.worker,
  });
  let answer = '';
  const api = await runProcess(
    'apps/api/dist/main.js',
    {
      DATABASE_URL: urlFor(meta.adminUrl, { user: 'decoyline_api', password: passwords.api }),
      PORT: '4198',
    },
    async () => {
      answer = await waitForHealth('http://127.0.0.1:4198/healthz');
    },
  );
  const keyFile = join(secrets, 'seal.key');
  const created = await runProcess('packages/runtime/src/cli/create-keys.ts', {}, undefined, [
    keyFile,
  ]);
  const publicKey = requireExit('the key command', created).trim().replace('SEAL_PUBLIC_KEY=', '');
  let done: Done = { reading: '', plan: '', maskedPlan: '' };
  const worker = await runProcess(
    'apps/worker/dist/main.js',
    {
      DATABASE_URL: urlFor(meta.adminUrl, { user: 'decoyline_worker', password: passwords.worker }),
      SEAL_PRIVATE_KEY_FILE: keyFile,
      COPIES_URL: copies.workerUrl,
      COPIES_DISK_GB: '100',
      PG_TOOLS_DIR: PG_TOOLS,
      LOG_LEVEL: 'trace',
    },
    async () => {
      done = await useTheWorker(Buffer.from(publicKey, 'base64'), passwords.api);
    },
  );
  say(`  ok    the worker read the source: ${done.reading}`);
  say(`  ok    the worker planned a slice: ${done.plan}`);
  say(`  ok    the worker planned it with masks: ${done.maskedPlan}`);
  for (const [name, text] of [
    ['log of the migration command', requireExit('the migration command', migrated)],
    ['log of the api', requireExit('the api', api)],
    ['log of the worker', requireExit('the worker', worker)],
    ['answer of /healthz', answer],
    ['log of our database server', await meta.logs()],
  ] as const) {
    requireClean(name, searchText(text, name));
  }
  await withClient(meta.adminUrl, async (admin) => {
    requireClean('our database', await searchDatabase(admin));

    say('\nThe rows of the slice, masked');
    const target = await targetFor(source.adminUrl);
    const rules = await strictRules();
    const masked = await maskTheSlice(target, 'copy_a', rules);
    requireClean(`${masked.rows} masked rows`, masked.findings);

    say('\nThe check can fail');
    const name = columnId('crm', 'attachments', 'file_name');
    const open = new Map(rules).set(name, {
      state: 'kept',
      maskKind: null,
      options: {},
      forType: 'text',
    });
    const leaking = await maskTheSlice(target, 'copy_b', open);
    if (leaking.findings.length !== 1) throw new Error('one unmasked column was not noticed');
    say('  ok    notices one column that isn’t masked');
    await admin.query(
      "INSERT INTO history (action, subject) VALUES ('test.planted', 'CANARY-text-0110')",
    );
    const planted = await searchDatabase(admin);
    if (!planted.some(({ place }) => place === 'public.history.subject')) {
      throw new Error('a value planted in our database was not noticed');
    }
    say('  ok    notices a value planted in our database');
  });

  say('\nNOT COVERED: no refresh exists yet, so this result does NOT show that a copy is');
  say('free of originals. Still to come:');
  for (const part of NOT_COVERED) say(`  --    ${part}`);
} catch (error) {
  say(`\nleak:check FAILED: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
} finally {
  await Promise.all([source.stop(), copies.stop(), meta.stop(), rm(secrets, { recursive: true })]);
}
