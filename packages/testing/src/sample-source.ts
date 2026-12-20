import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { startPostgres, urlFor } from './postgres.ts';
import type { PostgresMajor, TestPostgres } from './postgres.ts';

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
