import { randomBytes } from 'node:crypto';

import { connectPool, migrate } from '@decoyline/db';
import type { Pool } from '@decoyline/db';
import { createLogger, Registry } from '@decoyline/runtime';
import { startPostgres, urlFor, withClient } from '@decoyline/testing';
import type { Row, TestPostgres } from '@decoyline/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import argon2 from 'argon2';

import { createApi } from '../src/app.ts';
import type { Deps } from '../src/http/endpoint.ts';
import { createLimits } from '../src/http/limits.ts';
import { requestTimes } from '../src/http/metrics.ts';
import { hashOf } from '../src/http/secrets.ts';
import { readApiSettings } from '../src/settings.ts';

const PASSWORDS = { api: 'api_test', worker: 'worker_test' };

/** A public key nobody has the private key of: the API only seals. */
export const SETTINGS = {
  DATABASE_URL: 'postgres://decoyline_api:x@127.0.0.1:1/decoyline',
  SEAL_PUBLIC_KEY: Buffer.alloc(32, 9).toString('base64'),
  PUBLIC_URL: 'https://decoyline.test',
  COPIES_PUBLIC_HOST: 'copies.test',
  PORT: '4100',
  METRICS_PORT: '4101',
};

export interface Answer {
  status: number;
  body: Record<string, unknown> | undefined;
  headers: Record<string, string | string[] | number | undefined>;
  raw: string;
}

interface Send {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** A session cookie, or a token. */
  as?: string;
  /** Leave out the header that marks our own pages' changes. */
  bare?: boolean;
  ip?: string;
}

/** Our database, migrated, and the API on top of it, as the api account. */
export class ApiHarness {
  readonly meta: TestPostgres;
  readonly pool: Pool;
  readonly api: NestFastifyApplication;
  readonly deps: Deps;
  log: string[] = [];
  /** Moves the clock of the limits. */
  now = Date.parse('2026-12-20T10:00:00Z');

  private constructor(meta: TestPostgres, pool: Pool, api: NestFastifyApplication, deps: Deps) {
    this.meta = meta;
    this.pool = pool;
    this.api = api;
    this.deps = deps;
  }

  static async open(): Promise<ApiHarness> {
    const meta = await startPostgres({ database: 'decoyline' });
    await migrate({ url: meta.adminUrl, passwords: PASSWORDS });
    const pool = connectPool(
      urlFor(meta.adminUrl, { user: 'decoyline_api', password: PASSWORDS.api }),
      {
        max: 6,
        onIdleError: () => undefined,
      },
    );
    const box: { harness?: ApiHarness } = {};
    const logger = createLogger({
      service: 'api',
      level: 'debug',
      destination: { write: (line: string) => void box.harness?.log.push(line) },
    });
    const registry = new Registry();
    const deps: Deps = {
      pool,
      logger,
      settings: readApiSettings(SETTINGS),
      limits: createLimits(() => box.harness?.now ?? 0),
      requestTimes: requestTimes(registry),
    };
    const api = await createApi(deps);
    await api.init();
    await api.getHttpAdapter().getInstance().ready();
    box.harness = new ApiHarness(meta, pool, api, deps);
    return box.harness;
  }

  async close(): Promise<void> {
    await this.api.close();
    await this.pool.end();
    await this.meta.stop();
  }

  async admin<T extends Row>(text: string, values: unknown[] = []): Promise<T[]> {
    return withClient(
      this.meta.adminUrl,
      async (client) => (await client.query<T>(text, values)).rows,
    );
  }

  /** A person who can sign in, with this password. */
  async addPerson(email: string, password: string, isAdmin = false): Promise<string> {
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const [row] = await this.admin<{ id: string }>(
      `INSERT INTO people (email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4) RETURNING id`,
      [email, email.split('@')[0], hash, isAdmin],
    );
    return row?.id ?? '';
  }

  /** A source as rows only: nothing here reaches a real database. */
  async addSource(name: string): Promise<string> {
    const [row] = await this.admin<{ id: string }>(
      `INSERT INTO sources (name, host, port, database, username, sealed_password)
       VALUES ($1, 'db.test', 5432, 'shop', 'reader', '\\x00') RETURNING id`,
      [name],
    );
    return row?.id ?? '';
  }

  async addReleasedRefresh(sourceId: string): Promise<string> {
    await this.admin(
      `INSERT INTO rule_versions (source_id, version, rules) VALUES ($1, 1, '{}')
       ON CONFLICT DO NOTHING`,
      [sourceId],
    );
    const [row] = await this.admin<{ id: string }>(
      `INSERT INTO refreshes (source_id, rules_version, state, master_name, data_as_of, finished_at)
       VALUES ($1, 1, 'released', 'dl_m_' || substr(md5(random()::text), 1, 12), now(), now())
       RETURNING id`,
      [sourceId],
    );
    return row?.id ?? '';
  }

  async addCopy(sourceId: string, ownerId: string, state = 'ready'): Promise<string> {
    const refreshId = await this.addReleasedRefresh(sourceId);
    const [row] = await this.admin<{ id: string }>(
      `WITH part AS (SELECT substr(md5(random()::text), 1, 12) AS p)
       INSERT INTO copies (source_id, refresh_id, owner_id, name, database_name, login_name, state,
                           expires_at)
       SELECT $1, $2, $3, 'copy ' || p, 'dl_c_' || p, 'dl_u_' || p, $4::copy_state,
              now() + interval '7 days'
       FROM part RETURNING id`,
      [sourceId, refreshId, ownerId, state],
    );
    return row?.id ?? '';
  }

  /** A token that works, as its secret. */
  async addToken(
    sourceId: string,
    role: 'developer' | 'reviewer',
    createdBy: string,
  ): Promise<string> {
    const secret = `dl_${randomBytes(32).toString('base64url')}`;
    await this.admin(
      `INSERT INTO api_tokens (source_id, created_by, name, role, prefix, token_hash, expires_at)
       VALUES ($1, $2, 'test', $3, left($4, 7), $5, now() + interval '1 day')`,
      [sourceId, createdBy, role, secret, hashOf(secret)],
    );
    return secret;
  }

  async send(
    url: string,
    { method = 'GET', body, as, bare = false, ip }: Send = {},
  ): Promise<Answer> {
    const headers: Record<string, string> = {};
    if (as?.startsWith('dl_')) headers.authorization = `Bearer ${as}`;
    else if (as !== undefined) headers.cookie = `decoyline_session=${as}`;
    if (!bare && method !== 'GET') headers['x-decoyline-request'] = '1';
    const answer = await this.api.inject({
      method,
      url,
      headers,
      ...(body !== undefined && { payload: body as Record<string, unknown> }),
      ...(ip !== undefined && { remoteAddress: ip }),
    });
    const raw = answer.body;
    return {
      status: answer.statusCode,
      body: raw === '' ? undefined : (JSON.parse(raw) as Record<string, unknown>),
      headers: answer.headers,
      raw,
    };
  }

  /** Signs in and answers the session cookie. */
  async signIn(email: string, password: string): Promise<string> {
    const answer = await this.send('/v1/session', { method: 'POST', body: { email, password } });
    if (answer.status !== 200) throw new Error(`sign-in answered ${answer.status}`);
    return sessionOf(answer);
  }
}

export function sessionOf(answer: Answer): string {
  const header = String(answer.headers['set-cookie'] ?? '');
  const value = /decoyline_session=([^;]*)/.exec(header)?.[1];
  if (value === undefined) throw new Error('no session cookie');
  return value;
}
