// `pnpm leak:check`: runs what exists of Decoyline beside the canary source, then searches
// everything it wrote (tech spec §6). Needs `pnpm build` first.
//
// TODO(M5): this covers reading a source and planning a slice. There is no refresh yet, so a clean
// result says nothing about copies. Each milestone moves its line out of NOT_COVERED by running
// that part here; M5 adds the full pipeline and the crashes.

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  canariesFor,
  DEFAULT_MAJOR,
  searchDatabase,
  searchText,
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
import { sealPassword, sealRowKeys } from '../packages/runtime/src/index.ts';

const NOT_COVERED = [
  'masking (M4)',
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
}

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
          plan: await planASlice(pool, publicKey, id),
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

/** The worst case for a plan: every column kept, and the canary customer always included. */
async function planASlice(
  pool: ReturnType<typeof connectPool>,
  publicKey: Buffer,
  sourceId: string,
): Promise<string> {
  const person = await withClient(meta.adminUrl, (admin) =>
    admin.query<{ id: string }>(
      "INSERT INTO people (email, name) VALUES ('ada@example.com', 'Ada Example') RETURNING id",
    ),
  );
  const by = { sourceId, personId: person.rows[0]?.id ?? '' };
  const { rows: columns } = await pool.query<{ id: string; type: string }>(
    'SELECT id, type_name AS type FROM source_columns WHERE problem IS NULL AND NOT generated',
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
  const keys = [['873645129']];
  await saveSlice(pool, by, {
    rootTableId: root,
    share: 10,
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
  const planId = await requestPlan(pool, sourceId);
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const { rows } = await pool.query<{
      error: string | null;
      rows: number;
      tables: number;
      missing: boolean;
    }>(
      `SELECT error, (result ->> 'rows')::integer AS rows,
              jsonb_array_length(result -> 'tables') AS tables,
              result -> 'warnings' @> '[{"code": "always_include_missing"}]' AS missing
       FROM plans WHERE id = $1 AND finished_at IS NOT NULL`,
      [planId],
    );
    const plan = rows[0];
    if (plan && plan.error !== null) throw new Error(`no plan was made: ${plan.error}`);
    if (plan && plan.rows < 100) throw new Error('the plan has fewer rows than the source holds');
    if (plan?.missing) throw new Error('the plan did not find the canary customer');
    if (plan) return `${plan.rows} rows chosen in ${plan.tables} tables, the canary's included`;
    await sleep(100);
  }
  throw new Error('the worker did not make a plan in 30 seconds');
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

const [source, meta, secrets] = await Promise.all([
  startSampleSource(),
  startPostgres({ database: 'decoyline' }),
  mkdtemp(join(tmpdir(), 'decoyline-leak-check-')),
]);
try {
  say('leak:check, as far as M3 goes\n');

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
  let done: Done = { reading: '', plan: '' };
  const worker = await runProcess(
    'apps/worker/dist/main.js',
    {
      DATABASE_URL: urlFor(meta.adminUrl, { user: 'decoyline_worker', password: passwords.worker }),
      SEAL_PRIVATE_KEY_FILE: keyFile,
      LOG_LEVEL: 'trace',
    },
    async () => {
      done = await useTheWorker(Buffer.from(publicKey, 'base64'), passwords.api);
    },
  );
  say(`  ok    the worker read the source: ${done.reading}`);
  say(`  ok    the worker planned a slice: ${done.plan}`);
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

    say('\nThe check can fail');
    await admin.query(
      "INSERT INTO history (action, subject) VALUES ('test.planted', 'CANARY-text-0110')",
    );
    const planted = await searchDatabase(admin);
    if (!planted.some(({ place }) => place === 'public.history.subject')) {
      throw new Error('a value planted in our database was not noticed');
    }
    say('  ok    notices a value planted in our database');
  });

  say('\nNOT COVERED: no copy is made yet, so this result does NOT show that a copy is');
  say('free of originals. Still to come:');
  for (const part of NOT_COVERED) say(`  --    ${part}`);
} catch (error) {
  say(`\nleak:check FAILED: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
} finally {
  await Promise.all([source.stop(), meta.stop(), rm(secrets, { recursive: true })]);
}
