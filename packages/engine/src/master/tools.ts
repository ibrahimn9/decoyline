import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';

import type { SourceAddress } from '../structure/index.ts';

/** Anything that goes wrong with PostgreSQL's own tools. Never repeats what they wrote (BR-31). */
export class ToolError extends Error {
  override readonly name = 'ToolError';
}

/** The structure of a very large schema is a few megabytes (LLD 5 §1). */
const MOST_BYTES = 64 * 1024 * 1024;
const MOST_COMPLAINTS = 64 * 1024;
const MOST_TIME_MS = 10 * 60_000;

export interface Tools {
  /** Has `<major>/bin/pg_dump`, like `/usr/lib/postgresql`. */
  directory: string;
  /** Of the source: the tools must have the same (ADR-001). */
  version: number;
  signal?: AbortSignal | undefined;
}

interface Run {
  tool: 'pg_dump' | 'pg_restore';
  args: string[];
  env?: Record<string, string>;
  input?: Buffer;
}

/**
 * Runs a tool and answers what it wrote. Everything goes through pipes: the archive can hold
 * passwords and personal data, so it is never in a file (NFR-SAF-02).
 */
function run({ directory, version, signal }: Tools, { tool, args, env, input }: Run) {
  return new Promise<Buffer>((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(join(directory, String(version), 'bin', tool), args, {
      env: { PATH: process.env.PATH, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: MOST_TIME_MS,
      ...(signal && { signal }),
    });
    const written: Buffer[] = [];
    let size = 0;
    let complaints = '';
    const fail = (message: string) => {
      child.kill();
      reject(new ToolError(message));
    };
    child.stdout.on('data', (part: Buffer) => {
      size += part.length;
      if (size > MOST_BYTES) fail('The structure of the source is larger than 64 MB.');
      else written.push(part);
    });
    child.stderr.on('data', (part: Buffer) => {
      if (complaints.length < MOST_COMPLAINTS) complaints += part.toString('utf8');
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (signal?.aborted) reject(error);
      else if (error.code === 'ENOENT') {
        reject(new ToolError(`${tool} of PostgreSQL ${version} isn't installed on the worker.`));
      } else reject(new ToolError(`${tool} can't be started (${error.code ?? 'unknown'}).`));
    });
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(written));
      else reject(new ToolError(`${tool} failed${reasonIn(complaints)}.`));
    });
    // A tool that stops early closes its end. Its exit code says why.
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

const REASONS: [RegExp, string][] = [
  [/lock timeout|lock not available/i, ': a table was locked by someone else for too long'],
  [/permission denied/i, ': the account may not read something'],
  [/certificate|SSL/i, ': the encrypted connection was refused'],
  [/connection to server|could not connect/i, ': the source can’t be reached'],
  [/snapshot/i, ': the connection that holds the snapshot is gone'],
  [/version mismatch/i, ': it is older than the source'],
];

const reasonIn = (complaints: string): string =>
  REASONS.find(([pattern]) => pattern.test(complaints))?.[1] ?? '';

/** What ADR-009 asks for. Options for things an allow list drops anyway make a smaller archive. */
const DUMP = [
  '--format=custom',
  '--schema-only',
  '--no-owner',
  '--no-privileges',
  '--no-comments',
  '--no-publications',
  '--no-subscriptions',
  '--no-security-labels',
  '--no-tablespaces',
  '--no-table-access-method',
  '--no-toast-compression',
  '--lock-wait-timeout=5000',
  '--no-password',
];

/** The structure, as it was in the snapshot another connection holds open. */
export function dumpStructure(
  tools: Tools,
  address: SourceAddress,
  snapshot: string,
): Promise<Buffer> {
  return withFile(authorityOf(address), 'authority.pem', (authority) =>
    run(tools, {
      tool: 'pg_dump',
      args: [
        ...DUMP,
        ...(tools.version >= 18 ? ['--no-statistics'] : []),
        `--snapshot=${snapshot}`,
      ],
      env: {
        PGHOST: address.host,
        PGPORT: String(address.port),
        PGDATABASE: address.database,
        PGUSER: address.user,
        PGPASSWORD: address.password,
        PGSSLMODE: address.tls,
        PGGSSENCMODE: 'disable',
        PGAPPNAME: 'decoyline',
        PGTZ: 'UTC',
        PGCONNECT_TIMEOUT: '10',
        ...(authority !== null && { PGSSLROOTCERT: authority }),
      },
    }),
  );
}

/** pg_dump must trust the same authorities as our own connection. They are public. */
function authorityOf({ tls, authority }: SourceAddress): string | null {
  if (tls === 'disable' || tls === 'require') return null;
  return authority ?? rootCertificates.join('\n');
}

/** One line for each object. */
export const listArchive = async (tools: Tools, archive: Buffer): Promise<string> =>
  (await run(tools, { tool: 'pg_restore', args: ['--list'], input: archive })).toString('utf8');

/** The SQL of the chosen objects. Their file holds numbers only. */
export const readArchive = (
  tools: Tools,
  archive: Buffer,
  section: 'pre-data' | 'post-data',
  ids: readonly number[],
): Promise<string> =>
  withFile(`${ids.join('\n')}\n`, 'objects.txt', async (list) =>
    (
      await run(tools, {
        tool: 'pg_restore',
        args: [
          `--section=${section}`,
          '--no-owner',
          '--no-privileges',
          '--use-list',
          list ?? '',
          '--file=-',
        ],
        input: archive,
      })
    ).toString('utf8'),
  );

/** For what isn't secret only. The folder is private to this user and always removed. */
async function withFile<T>(
  content: string | null,
  name: string,
  work: (path: string | null) => Promise<T>,
): Promise<T> {
  if (content === null) return work(null);
  const folder = await mkdtemp(join(tmpdir(), 'decoyline-'));
  try {
    const path = join(folder, name);
    await writeFile(path, content, { mode: 0o600 });
    return await work(path);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
