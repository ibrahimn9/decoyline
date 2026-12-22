import pg from 'pg';

import { literal, sql } from '../sql/index.ts';
import { VALUE_FORMATS } from './formats.ts';
import { findAccountProblems } from './account.ts';
import type { AccountProblem } from './account.ts';

export type TlsMode = 'verify-full' | 'verify-ca' | 'require' | 'disable';

export interface SourceAddress {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  tls: TlsMode;
  /** PEM certificate of the authority that signed the server's, when it isn't a public one. */
  authority?: string;
}

export type SourceErrorCode =
  | 'unreachable'
  | 'sign_in_failed'
  | 'tls_failed'
  | 'unsupported_version'
  | 'can_write'
  | 'query_failed';

/**
 * Anything that goes wrong with a source. The message is ours and can be shown and logged: it
 * never repeats PostgreSQL's, which can quote a row (BR-31), and has no cause for the same reason.
 */
export class SourceError extends Error {
  override readonly name = 'SourceError';
  readonly code: SourceErrorCode;
  readonly problems: readonly AccountProblem[];

  constructor(code: SourceErrorCode, message: string, problems: readonly AccountProblem[] = []) {
    super(message);
    this.code = code;
    this.problems = problems;
  }
}

/** ADR-001. */
export const OLDEST_VERSION = 15;
export const NEWEST_VERSION = 19;

const CONNECT_TIMEOUT_MS = 10_000;

/** LLD 2 §1. Sent before anything else, so that every later query runs under these limits. */
const SESSION = `
  SET default_transaction_read_only = on;
  SET row_security = off;
  SET search_path = pg_catalog;
  ${VALUE_FORMATS};
  SET cursor_tuple_fraction = 1;
  SET synchronize_seqscans = off;
  SET statement_timeout = '10min';
  SET lock_timeout = '5s';
  SET idle_in_transaction_session_timeout = '5min'`;

/** Ends a query soon after we are gone. Not every system the source runs on can do this. */
const END_WITH_US = "SET client_connection_check_interval = '5s'";

export interface SourceSession {
  client: pg.Client;
  /** Major version, such as 18. */
  version: number;
}

export interface SourceOptions {
  /** Aborting drops the connection, which makes the running query fail. */
  signal?: AbortSignal | undefined;
  /** Reads what another session sees, which must stay open meanwhile (FR-REF-02). */
  snapshot?: string | undefined;
}

/**
 * Connects, refuses an unsupported version or an account that can do more than read, and runs
 * `work` inside one read-only snapshot. There is no other way to reach a source.
 */
export async function withSource<T>(
  address: SourceAddress,
  work: (session: SourceSession) => Promise<T>,
  { signal, snapshot }: SourceOptions = {},
): Promise<T> {
  const config: pg.ClientConfig = {
    host: address.host,
    port: address.port,
    database: address.database,
    user: address.user,
    password: address.password,
    ssl: tlsOptions(address),
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    application_name: 'decoyline',
  };
  const client = new pg.Client(config);
  // Without a listener, a connection lost between two queries would end the whole process. The
  // next query reports it.
  client.on('error', () => undefined);

  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => undefined);
    throw connectionError(error, address);
  }

  let session: number | null = null;
  const stop = () => {
    // PostgreSQL finishes a query before it notices that nobody waits for it any more.
    if (session !== null) void cancelQuery(config, session);
    void client.end().catch(() => undefined);
  };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    signal?.throwIfAborted();
    await client.query(SESSION);
    await client.query(END_WITH_US).catch(() => undefined);
    session = await readSession(client);
    const version = await readVersion(client);
    const problems = await findAccountProblems(client);
    if (problems.length > 0) {
      throw new SourceError(
        'can_write',
        `${address.user} can do more than read. Remove these rights and try again.`,
        problems,
      );
    }
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    if (snapshot !== undefined) {
      await client.query(sql`SET TRANSACTION SNAPSHOT ${literal(snapshot)}`);
    }
    return await work({ client, version });
  } catch (error) {
    throw queryError(error);
  } finally {
    signal?.removeEventListener('abort', stop);
    // Ending the connection also ends the transaction. There is nothing to commit.
    await client.end().catch(() => undefined);
  }
}

async function readSession(client: pg.Client): Promise<number | null> {
  const { rows } = await client.query<{ id: number }>('SELECT pg_backend_pid() AS id');
  return rows[0]?.id ?? null;
}

/**
 * Ends what a session of ours is doing (FR-REF-04). An account may always do this to its own
 * sessions. If there is no free connection, END_WITH_US ends it a few seconds later.
 */
async function cancelQuery(config: pg.ClientConfig, session: number): Promise<void> {
  const client = new pg.Client(config);
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.query('SELECT pg_cancel_backend($1)', [session]);
  } catch {
    // Nobody waits for this, and there is nothing else to try.
  } finally {
    await client.end().catch(() => undefined);
  }
}

function tlsOptions({ tls, authority }: SourceAddress): pg.ClientConfig['ssl'] {
  const ca = authority === undefined ? {} : { ca: authority };
  switch (tls) {
    case 'disable':
      return false;
    case 'require':
      return { rejectUnauthorized: false };
    case 'verify-ca':
      return { ...ca, rejectUnauthorized: true, checkServerIdentity: () => undefined };
    case 'verify-full':
      return { ...ca, rejectUnauthorized: true };
  }
}

async function readVersion(client: pg.Client): Promise<number> {
  const { rows } = await client.query<{ version: number }>(
    "SELECT current_setting('server_version_num')::integer / 10000 AS version",
  );
  const version = rows[0]?.version ?? 0;
  if (version < OLDEST_VERSION || version > NEWEST_VERSION) {
    throw new SourceError(
      'unsupported_version',
      `The source runs PostgreSQL ${version}. Decoyline supports ${OLDEST_VERSION} to ${NEWEST_VERSION}.`,
    );
  }
  return version;
}

const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
};

function connectionError(error: unknown, { host, port, database, user }: SourceAddress) {
  const code = codeOf(error);
  const place = `${host}:${port}`;
  if (code.startsWith('28')) {
    return new SourceError('sign_in_failed', `${place} refused the user ${user} or its password.`);
  }
  if (code === '3D000') {
    return new SourceError('sign_in_failed', `${place} has no database named ${database}.`);
  }
  if (code === '42501') {
    return new SourceError('sign_in_failed', `${user} may not connect to ${database}.`);
  }
  if (code === '53300') {
    return new SourceError('unreachable', `${place} has no free connection for ${user}.`);
  }
  if (/CERT|SELF_SIGNED|UNABLE_TO|^ERR_(TLS|SSL)/.test(code)) {
    return new SourceError('tls_failed', `The certificate of ${place} was refused (${code}).`);
  }
  if (error instanceof Error && error.message.includes('does not support SSL')) {
    return new SourceError('tls_failed', `${place} doesn't offer an encrypted connection.`);
  }
  return new SourceError('unreachable', `${place} can't be reached${code && ` (${code})`}.`);
}

/** Keeps the code and the names PostgreSQL gives, and drops its text. */
function queryError(error: unknown): unknown {
  if (!(error instanceof pg.DatabaseError)) return error;
  const { code = 'unknown', schema, table, column } = error;
  const place = [schema, table, column].filter((name) => name !== undefined).join('.');
  const hint = QUERY_HINTS[code];
  return new SourceError(
    'query_failed',
    [`A query on the source failed (${code})`, place && ` at ${place}`, hint && `: ${hint}`, '.']
      .filter(Boolean)
      .join(''),
  );
}

const QUERY_HINTS: Record<string, string> = {
  '42501': 'the account may not read something, or row-level security would hide rows from it',
  '55P03': 'a table was locked by someone else for too long',
  '57014': 'it took longer than the time limit',
  '40001': 'the replica cancelled it; try at a quieter time',
};

/** How to open more connections to the same source, and how many at most. */
export interface MoreSessions {
  address: SourceAddress;
  /** All together, this session's included (NFR-PRD-02). */
  connections: number;
  signal?: AbortSignal | undefined;
}

/**
 * Runs `work` with other connections that read the same snapshot as this session, and closes them
 * afterwards (FR-REF-02). A source without a free connection gives fewer, and that is all.
 */
export async function withOtherSessions<T>(
  session: SourceSession,
  { address, connections, signal }: MoreSessions,
  work: (others: readonly SourceSession[]) => Promise<T>,
): Promise<T> {
  if (connections <= 1) return work([]);
  const snapshot = await shareSnapshot(session);
  const done = Promise.withResolvers<undefined>();
  const others: SourceSession[] = [];
  const failures: unknown[] = [];
  const opened = Array.from({ length: connections - 1 }, () => {
    const isOpen = Promise.withResolvers<undefined>();
    const held = withSource(
      address,
      async (other) => {
        others.push(other);
        isOpen.resolve(undefined);
        await done.promise;
      },
      { signal, snapshot },
    )
      .catch((error: unknown) => {
        if (error instanceof SourceError && error.code === 'unreachable') return;
        failures.push(error);
      })
      .finally(() => {
        isOpen.resolve(undefined);
      });
    return { isOpen: isOpen.promise, held };
  });
  try {
    await Promise.all(opened.map(({ isOpen }) => isOpen));
    if (failures.length > 0) throw failures[0];
    return await work(others);
  } finally {
    done.resolve(undefined);
    await Promise.all(opened.map(({ held }) => held));
  }
}

/** The name of each session's snapshot, once it was shared. */
const shared = new WeakMap<pg.Client, string>();

/** Names this session's snapshot, so that others read the same moment while it is open. */
export async function shareSnapshot({ client }: SourceSession): Promise<string> {
  const known = shared.get(client);
  if (known !== undefined) return known;
  const { rows } = await client.query<{ name: string }>('SELECT pg_export_snapshot() AS name');
  const name = rows[0]?.name ?? '';
  shared.set(client, name);
  return name;
}
