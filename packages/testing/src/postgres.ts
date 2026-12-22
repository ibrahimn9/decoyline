import { PostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';

/**
 * The newest minor release of every major version we support as a source (ADR-001). The dev stack
 * uses the one of DEFAULT_MAJOR; test/images.test.ts checks that they agree.
 */
export const IMAGES = {
  15: 'postgres:15.20-alpine',
  16: 'postgres:16.16-alpine',
  17: 'postgres:17.12-alpine',
  18: 'postgres:18.7-alpine',
  19: 'postgres:19.0-alpine',
} as const;

export type PostgresMajor = keyof typeof IMAGES;
export const DEFAULT_MAJOR: PostgresMajor = 18;

/**
 * Which versions the sample source is tested on: the default one, or the list in
 * DECOYLINE_PG_VERSIONS. CI tests all of them (tech spec §6).
 */
export function testedMajors(list = process.env.DECOYLINE_PG_VERSIONS): PostgresMajor[] {
  if (list === undefined || list === '') return [DEFAULT_MAJOR];
  return list.split(',').map((text) => {
    const major = Number(text);
    if (!(major in IMAGES)) throw new Error(`DECOYLINE_PG_VERSIONS: ${text} is not supported`);
    return major as PostgresMajor;
  });
}

export interface PostgresOptions {
  major?: PostgresMajor;
  /** Another image than the one of `major`, to test that an unsupported version is refused. */
  image?: string;
  /** The database the scripts run in; `postgres` when left out. */
  database?: string;
  /** Absolute paths of scripts the server runs while it is created, in name order. */
  initScripts?: string[];
  environment?: Record<string, string>;
  /** Extra server settings, as in `{ wal_level: 'logical' }`. */
  settings?: Record<string, string>;
  /** Size of the disk its data is on, as in `320m`. As large as needed when left out. */
  disk?: string;
  /**
   * A Docker volume for its data instead of memory, for measuring. It stays when the server stops,
   * and the server is asked to end in order, so that the next one can start with it.
   */
  volume?: string;
  /** Memory and shared memory of the container, in GB. As large as needed when left out. */
  memory?: number;
}

export interface TestPostgres {
  /** Superuser address of that database. */
  adminUrl: string;
  /** Everything the server has written to its log so far. */
  logs(): Promise<string>;
  /** Files of the server that hold this text, whatever the case: tables, its transaction log… */
  filesWith(text: string): Promise<string[]>;
  stop(): Promise<void>;
}

/**
 * A throwaway server. Its data lives in memory and durability is off: that only makes tests
 * faster, queries behave the same.
 */
export async function startPostgres(options: PostgresOptions = {}): Promise<TestPostgres> {
  const major = options.major ?? DEFAULT_MAJOR;
  const settings = { fsync: 'off', synchronous_commit: 'off', ...options.settings };
  const prepared = new PostgreSqlContainer(options.image ?? IMAGES[major])
    .withDatabase(options.database ?? 'postgres')
    .withUsername('postgres')
    .withPassword('postgres_test')
    .withEnvironment(options.environment ?? {})
    .withCopyFilesToContainer(
      (options.initScripts ?? []).map((source) => ({
        source,
        target: `/docker-entrypoint-initdb.d/${source.slice(source.lastIndexOf('/') + 1)}`,
      })),
    )
    .withCommand([
      'postgres',
      ...Object.entries(settings).flatMap(([name, value]) => ['-c', `${name}=${value}`]),
    ]);
  // The images moved their data directory in version 18.
  const data =
    major >= 18 && options.image === undefined ? '/var/lib/postgresql' : '/var/lib/postgresql/data';
  if (options.volume === undefined) {
    prepared.withTmpFs({ [data]: options.disk === undefined ? 'rw' : `rw,size=${options.disk}` });
  } else {
    prepared.withBindMounts([{ source: options.volume, target: data }]).withStartupTimeout(600_000);
  }
  if (options.memory !== undefined) {
    prepared
      .withResourcesQuota({ memory: options.memory })
      .withSharedMemorySize(options.memory * 1024 ** 3);
  }
  const container = await prepared.start();

  return {
    adminUrl: container.getConnectionUri(),
    async logs() {
      const stream = await container.logs();
      const chunks: Buffer[] = [];
      // The stream follows the log and never ends by itself: stop at the first quiet moment.
      await new Promise<void>((resolve, reject) => {
        let quiet = setTimeout(resolve, 1000);
        stream.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.from(chunk));
          clearTimeout(quiet);
          quiet = setTimeout(resolve, 300);
        });
        stream.on('end', resolve);
        stream.on('error', reject);
      });
      stream.destroy();
      return Buffer.concat(chunks).toString('utf8');
    },
    async filesWith(text) {
      const { output, stderr, exitCode } = await container.exec([
        'grep',
        '-rlaiF',
        text,
        '/var/lib/postgresql',
      ]);
      // 1: found nothing. A file can also go away while it is read.
      if (exitCode !== 0 && exitCode !== 1 && !/No such file/.test(stderr)) {
        throw new Error('the files of the server could not be searched');
      }
      return output.split('\n').filter((line) => line.startsWith('/'));
    },
    async stop() {
      await container.stop(options.volume === undefined ? {} : { timeout: 120_000 });
    },
  };
}

/** The same server, with another database or login. */
export function urlFor(
  url: string,
  change: { database?: string; user?: string; password?: string },
): string {
  const next = new URL(url);
  if (change.database !== undefined) next.pathname = `/${encodeURIComponent(change.database)}`;
  if (change.user !== undefined) next.username = encodeURIComponent(change.user);
  if (change.password !== undefined) next.password = encodeURIComponent(change.password);
  return next.toString();
}

/** Opens one connection, runs `work`, and always closes it. */
export async function withClient<T>(
  url: string,
  work: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** A connection that stays open, to see what happens to it. */
export async function openSession(url: string) {
  const client = new pg.Client({ connectionString: url });
  // PostgreSQL ended it, or the network did. Without a listener, the process would end.
  const ended = new Promise<void>((resolve) => {
    client.on('error', () => {
      resolve();
    });
  });
  await client.connect();
  return { client, ended, close: () => client.end().catch(() => undefined) };
}

export type Client = pg.Client;
export type Row = pg.QueryResultRow;

/** The SQLSTATE a statement fails with, or undefined if it works. */
export async function failureCode(attempt: Promise<unknown>): Promise<string | undefined> {
  try {
    await attempt;
    return undefined;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code !== 'string') throw error;
    return code;
  }
}
