import { randomUUID } from 'node:crypto';

import { quoteIdent, sql } from '@decoyline/engine/sql';
import { startPostgres, urlFor, withClient } from '@decoyline/testing';

export const PASSWORDS = { api: `api's "password"`, worker: 'worker\\password' };

export interface MetaServer {
  /** Creates an empty database and returns its superuser address. */
  createDatabase(): Promise<string>;
  stop(): Promise<void>;
}

export async function startMetaServer(): Promise<MetaServer> {
  const server = await startPostgres();
  return {
    async createDatabase() {
      const database = `meta_${randomUUID()}`;
      await withClient(server.adminUrl, (admin) =>
        admin.query(sql`CREATE DATABASE ${quoteIdent(database)}`),
      );
      return urlFor(server.adminUrl, { database });
    },
    stop: () => server.stop(),
  };
}

export const apiUrl = (url: string) =>
  urlFor(url, { user: 'decoyline_api', password: PASSWORDS.api });
export const workerUrl = (url: string) =>
  urlFor(url, { user: 'decoyline_worker', password: PASSWORDS.worker });
