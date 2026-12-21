import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PG_TOOLS, urlFor, withClient } from '@decoyline/testing';
import { vi } from 'vitest';

import type { Harness } from './support.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

/** Several of them run at the same time. */
async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

/** The worker as a process of its own, so that it can be killed without a warning (LLD 5 §5). */
export class WorkerProcess {
  readonly #at: Harness;
  readonly #child: ChildProcess;
  readonly #secrets: string;
  readonly #exit: Promise<unknown>;

  private constructor(at: Harness, child: ChildProcess, secrets: string) {
    this.#at = at;
    this.#child = child;
    this.#secrets = secrets;
    this.#exit = once(child, 'exit');
  }

  static async start(at: Harness): Promise<WorkerProcess> {
    const secrets = await mkdtemp(join(tmpdir(), 'decoyline-worker-'));
    const keyFile = join(secrets, 'seal.key');
    await writeFile(keyFile, at.sealKeyFile, { mode: 0o600 });
    const child = spawn(process.execPath, [MAIN], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        DATABASE_URL: urlFor(at.meta.adminUrl, {
          user: 'decoyline_worker',
          password: 'worker_test',
        }),
        SEAL_PRIVATE_KEY_FILE: keyFile,
        COPIES_URL: at.copies.workerUrl,
        COPIES_DISK_GB: '100',
        PG_TOOLS_DIR: PG_TOOLS,
        METRICS_PORT: String(await freePort()),
      },
      stdio: 'ignore',
    });
    return new WorkerProcess(at, child, secrets);
  }

  /** Waits until it works on a job of this kind. */
  async hasJob(task: string): Promise<void> {
    await withClient(this.#at.meta.adminUrl, (admin) =>
      vi.waitFor(
        async () => {
          const { rows } = await admin.query(
            `SELECT FROM graphile_worker.jobs WHERE task_identifier = $1 AND locked_at IS NOT NULL`,
            [task],
          );
          if (rows.length === 0) throw new Error(`no ${task} yet`);
        },
        { timeout: 15_000, interval: 5 },
      ),
    );
  }

  async kill(): Promise<void> {
    this.#child.kill('SIGKILL');
    if (this.#child.exitCode === null && this.#child.signalCode === null) await this.#exit;
    await rm(this.#secrets, { recursive: true, force: true });
  }
}
