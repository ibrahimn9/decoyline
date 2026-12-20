import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { startPostgres, urlFor } from './postgres.ts';
import type { PostgresMajor, PostgresOptions, TestPostgres } from './postgres.ts';

const SCRIPTS = fileURLToPath(new URL('../sample-source/', import.meta.url));
const READER_PASSWORD = 'reader_test';

export interface SampleSource extends TestPostgres {
  /** The read-only account Decoyline uses. Product code gets only this one. */
  readerUrl: string;
}

/** Starts the invented company's database, created by PostgreSQL's own init scripts. */
export async function startSampleSource(major?: PostgresMajor): Promise<SampleSource> {
  const server = await startPostgres({
    ...(major === undefined ? {} : { major }),
    database: 'shop',
    environment: { SOURCE_READER_PASSWORD: READER_PASSWORD },
    initScripts: readdirSync(SCRIPTS)
      .filter((name) => /\.(sql|sh)$/.test(name))
      .sort()
      .map((name) => `${SCRIPTS}${name}`),
  });
  return {
    ...server,
    readerUrl: urlFor(server.adminUrl, { user: 'decoyline_reader', password: READER_PASSWORD }),
  };
}

const COPIES_SETUP = fileURLToPath(
  new URL('../../../infra/compose/copies-init/10-lock-down.sh', import.meta.url),
);

export interface TestCopies extends TestPostgres {
  /** The worker's account: not a superuser, like in a real installation (COPIES_URL). */
  workerUrl: string;
}

/** An empty copies server, set up by the script of the dev stack. */
export async function startCopiesServer(
  major?: PostgresMajor,
  { disk }: Pick<PostgresOptions, 'disk'> = {},
): Promise<TestCopies> {
  const server = await startPostgres({
    ...(disk === undefined ? {} : { disk }),
    ...(major === undefined ? {} : { major }),
    environment: { COPIES_WORKER_PASSWORD: 'copies_test' },
    initScripts: [COPIES_SETUP],
    // To find out what the server writes down about us.
    settings: { log_statement: 'all' },
  });
  return {
    ...server,
    workerUrl: urlFor(server.adminUrl, { user: 'decoyline_copies', password: 'copies_test' }),
  };
}

/** `pg_dump` and `pg_restore` of every version, run from the images the tests use. */
export const PG_TOOLS = fileURLToPath(new URL('../../../infra/pg-tools', import.meta.url));
