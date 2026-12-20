import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import { literal, quoteIdent, sql } from '@decoyline/engine/sql';
import type { SqlText } from '@decoyline/engine/sql';
import pg from 'pg';

import { installJobQueue, JOB_QUEUE_RIGHTS } from './jobs.ts';

const MIGRATIONS = new URL('../migrations/', import.meta.url);
const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;
/** Any constant: two migration runs on one database wait for each other. */
const LOCK = 4_310_001;

export interface MigrateOptions {
  /**
   * A superuser, or the database's owner with CREATEROLE. Only the migration command has it:
   * the api and the worker can't change tables.
   */
  url: string;
  /** Set on every run, so a changed setting takes effect. */
  passwords: { api: string; worker: string };
  directory?: URL;
}

export interface MigrateResult {
  applied: string[];
  alreadyApplied: number;
}

export class MigrationError extends Error {
  override readonly name = 'MigrationError';
}

interface Migration {
  name: string;
  text: string;
  checksum: string;
}

async function readMigrations(directory: URL): Promise<Migration[]> {
  const names = (await readdir(directory)).sort();
  const odd = names.find((name) => !FILE_NAME.test(name));
  if (odd !== undefined) throw new MigrationError(`${odd} is not named like 0001_name.sql`);
  return Promise.all(
    names.map(async (name) => {
      const text = await readFile(new URL(name, directory), 'utf8');
      return { name, text, checksum: createHash('sha256').update(text).digest('hex') };
    }),
  );
}

/**
 * Brings our own database up to date. Each migration runs once, in its own transaction, as
 * `decoyline_owner`. Migrations only go forward: an edited or missing one stops the run.
 */
export async function migrate(options: MigrateOptions): Promise<MigrateResult> {
  const migrations = await readMigrations(options.directory ?? MIGRATIONS);
  const client = new pg.Client({ connectionString: options.url });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK]);
    await prepareAccounts(client, options.passwords);
    await asOwner(client, () =>
      client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text PRIMARY KEY,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`),
    );

    const { rows } = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM schema_migrations ORDER BY name',
    );
    const pending = pendingMigrations(migrations, rows);
    for (const migration of pending) await apply(client, migration);

    await installJobQueue(options.url);
    await asOwner(client, () => client.query(JOB_QUEUE_RIGHTS));
    return { applied: pending.map(({ name }) => name), alreadyApplied: rows.length };
  } finally {
    await client.end();
  }
}

function pendingMigrations(
  migrations: Migration[],
  applied: { name: string; checksum: string }[],
): Migration[] {
  applied.forEach((row, i) => {
    const expected = migrations[i];
    if (expected?.name !== row.name) {
      throw new MigrationError(
        `the database has ${row.name}, but this version of Decoyline doesn't: it is older than the database`,
      );
    }
    if (expected.checksum !== row.checksum) {
      throw new MigrationError(`${row.name} was edited after it ran; add a new migration instead`);
    }
  });
  return migrations.slice(applied.length);
}

async function apply(client: pg.Client, migration: Migration): Promise<void> {
  try {
    await asOwner(client, async () => {
      await client.query(migration.text);
      await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [
        migration.name,
        migration.checksum,
      ]);
    });
  } catch (error) {
    throw new MigrationError(`${migration.name} failed, nothing of it was kept`, { cause: error });
  }
}

async function asOwner(client: pg.Client, work: () => Promise<unknown>): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query('SET LOCAL ROLE decoyline_owner');
    await work();
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** Accounts belong to the whole server, so they can't be part of a numbered migration. */
async function prepareAccounts(
  client: pg.Client,
  passwords: MigrateOptions['passwords'],
): Promise<void> {
  const accounts: [string, SqlText][] = [
    ['decoyline_owner', sql`NOLOGIN`],
    ['decoyline_api', sql`LOGIN PASSWORD ${literal(passwords.api)}`],
    ['decoyline_worker', sql`LOGIN PASSWORD ${literal(passwords.worker)}`],
  ];
  for (const [name, options] of accounts) {
    const { rowCount } = await client.query('SELECT FROM pg_roles WHERE rolname = $1', [name]);
    const verb = rowCount === 0 ? sql`CREATE` : sql`ALTER`;
    await client.query(sql`${verb} ROLE ${quoteIdent(name)} ${options}`);
  }

  const {
    rows: [session],
  } = await client.query<{ database: string; login: string; superuser: boolean }>(
    `SELECT current_database() AS database, current_user AS login, rolsuper AS superuser
     FROM pg_roles WHERE rolname = current_user`,
  );
  if (!session) throw new MigrationError('the current account has no entry in pg_roles');
  const database = quoteIdent(session.database);
  if (!session.superuser) {
    await client.query(sql`GRANT decoyline_owner TO ${quoteIdent(session.login)}`);
  }

  await client.query(sql`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
  await client.query(sql`GRANT CONNECT ON DATABASE ${database} TO decoyline_api, decoyline_worker`);
  // The job queue has its own schema.
  await client.query(sql`GRANT CREATE ON DATABASE ${database} TO decoyline_owner`);
  await client.query('GRANT USAGE, CREATE ON SCHEMA public TO decoyline_owner');
  await client.query('GRANT USAGE ON SCHEMA public TO decoyline_api, decoyline_worker');
}
