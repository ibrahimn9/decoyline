import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { startPostgres, urlFor } from './postgres.ts';
import { PG_TOOLS, startCopiesServer, startSampleSource } from './sample-source.ts';
import type { SampleSource, TestCopies } from './sample-source.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const PASSWORDS = { api: 'api_test', worker: 'worker_test' };

/** Everything as in a real installation, with invented data. */
export interface RunningDecoyline {
  url: string;
  /** Makes the first admin, once. */
  welcomeLink: string;
  source: SampleSource;
  /** Of our database. */
  metaUrl: string;
  /** The process that reads, masks and checks. */
  workerPid: number;
  /** What the api and the worker wrote so far. */
  log: () => string;
  stop: () => Promise<void>;
}

/** Runs one of our programs with these settings only, so that nothing of this machine counts. */
function run(script: string, settings: Record<string, string>, parameters: string[] = []) {
  const child = spawn(process.execPath, [join(ROOT, script), ...parameters], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...settings },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const ended = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  return { child, output: () => output, ended };
}

async function runToEnd(...what: Parameters<typeof run>): Promise<string> {
  const { output, ended } = run(...what);
  if ((await ended) !== 0) throw new Error(`${what[0]} failed:\n${output()}`);
  return output();
}

async function untilReady(url: string, process: ReturnType<typeof run>): Promise<void> {
  for (const end = performance.now() + 60_000; performance.now() < end;) {
    if (process.child.exitCode !== null) break;
    const answer = await fetch(`${url}/readyz`).catch(() => undefined);
    if (answer?.ok) return;
    await sleep(100);
  }
  throw new Error(`${url} never got ready:\n${process.output()}`);
}

const endOf = async ({ child, ended }: { child: ChildProcess; ended: Promise<unknown> }) => {
  child.kill('SIGTERM');
  await ended;
};

/**
 * The api with the built interface, the worker, our database, a copies server and the sample
 * source. Needs `pnpm build` first. The two ports after `port` are for metrics. Other servers can
 * be given instead of the last two: they are stopped with the rest.
 */
export async function startDecoyline(
  port: number,
  webDir: string,
  given?: { copies: TestCopies; source: SampleSource; workerOptions?: string },
): Promise<RunningDecoyline> {
  const servers = await Promise.all([
    startPostgres(),
    given?.copies ?? startCopiesServer(),
    given?.source ?? startSampleSource(),
  ]);
  const [meta, copies, source] = servers;
  const folder = await mkdtemp(join(tmpdir(), 'decoyline-run-'));
  const programs: ReturnType<typeof run>[] = [];
  const stop = async () => {
    await Promise.all(programs.map(endOf));
    await Promise.all(servers.map((server) => server.stop()));
    await rm(folder, { recursive: true, force: true });
  };
  try {
    const keyFile = join(folder, 'seal.key');
    const [printed] = await Promise.all([
      runToEnd('packages/runtime/src/cli/create-keys.ts', {}, [keyFile]),
      runToEnd('packages/db/src/cli/migrate.ts', {
        DATABASE_MIGRATE_URL: meta.adminUrl,
        DATABASE_API_PASSWORD: PASSWORDS.api,
        DATABASE_WORKER_PASSWORD: PASSWORDS.worker,
      }),
    ]);
    const url = `http://localhost:${port}`;
    const address = new URL(copies.adminUrl);
    const databaseUrl = (name: 'api' | 'worker') =>
      urlFor(meta.adminUrl, { user: `decoyline_${name}`, password: PASSWORDS[name] });
    const api = run('apps/api/dist/main.js', {
      DATABASE_URL: databaseUrl('api'),
      SEAL_PUBLIC_KEY: printed.trim().replace('SEAL_PUBLIC_KEY=', ''),
      PUBLIC_URL: url,
      COPIES_PUBLIC_HOST: address.hostname,
      COPIES_PUBLIC_PORT: address.port,
      WEB_DIR: webDir,
      PORT: String(port),
      METRICS_PORT: String(port + 1),
    });
    const worker = run('apps/worker/dist/main.js', {
      DATABASE_URL: databaseUrl('worker'),
      SEAL_PRIVATE_KEY_FILE: keyFile,
      COPIES_URL: copies.workerUrl,
      COPIES_DISK_GB: '100',
      PG_TOOLS_DIR: PG_TOOLS,
      METRICS_PORT: String(port + 2),
      NODE_OPTIONS: given?.workerOptions ?? '',
    });
    programs.push(api, worker);
    await Promise.all([untilReady(url, api), untilReady(`http://localhost:${port + 2}`, worker)]);
    const welcomeLink = /http\S+\/welcome\?first=1#[\w-]+/.exec(api.output())?.[0];
    if (welcomeLink === undefined) throw new Error('the api wrote no link for the first admin');
    return {
      url,
      welcomeLink,
      source,
      metaUrl: meta.adminUrl,
      workerPid: worker.child.pid ?? 0,
      log: () => api.output() + worker.output(),
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
