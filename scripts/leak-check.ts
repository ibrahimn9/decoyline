// `pnpm leak:check`: runs what exists of Decoyline beside the canary source, then searches
// everything it wrote (tech spec §6). Needs `pnpm build` first.
//
// TODO(M5): this is only the frame. There is no refresh yet, so no part of Decoyline reads the
// source, and a clean result proves nothing about leaks. Each milestone moves its line out of
// NOT_COVERED by running that part here; M5 adds the full pipeline and the crashes.

import { spawn } from 'node:child_process';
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

const NOT_COVERED = [
  'reading the structure and sampling columns (M2)',
  'plans and chosen keys (M3)',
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
): Promise<Run> {
  const child = spawn(process.execPath, [script], {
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

const [source, meta] = await Promise.all([
  startSampleSource(),
  startPostgres({ database: 'decoyline' }),
]);
try {
  say('leak:check, as far as M1 goes\n');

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
  const worker = await runProcess(
    'apps/worker/dist/main.js',
    {
      DATABASE_URL: urlFor(meta.adminUrl, { user: 'decoyline_worker', password: passwords.worker }),
    },
    () => sleep(1000),
  );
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

  say('\nNOT COVERED: nothing reads the source yet, so this result does NOT show that');
  say('Decoyline keeps originals inside production. Still to come:');
  for (const part of NOT_COVERED) say(`  --    ${part}`);
} catch (error) {
  say(`\nleak:check FAILED: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
} finally {
  await Promise.all([source.stop(), meta.stop()]);
}
