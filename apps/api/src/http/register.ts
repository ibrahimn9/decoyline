import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { PROBLEMS, problemType } from '@decoyline/contracts';
import type { Problem, ProblemCode } from '@decoyline/contracts';
import {
  claimKey,
  findSessionCaller,
  findTokenCaller,
  keepAnswer,
  releaseKey,
  sourceOf,
} from '@decoyline/db';
import type { Caller, SourceRole } from '@decoyline/db';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import type { Context, Deps, Endpoint } from './endpoint.ts';
import { translate } from './errors.ts';
import { notFound, ProblemError } from './problem.ts';
import { hashOf, TOKEN_PREFIX } from './secrets.ts';

export const SESSION_COOKIE = 'decoyline_session';
/** Other sites can't send it, so a request with it was made by our own pages (LLD 6 §1). */
export const REQUEST_HEADER = 'x-decoyline-request';

const RANK: Record<SourceRole | 'admin', number> = { developer: 1, reviewer: 2, admin: 3 };
const ids = z.uuid();

/** Adds every endpoint of the table to the server, behind the same checks (ADR-026). */
export function registerEndpoints(
  server: FastifyInstance,
  endpoints: readonly Endpoint[],
  deps: Deps,
): void {
  for (const one of endpoints) {
    server.route({
      method: one.method,
      url: one.path,
      handler: (request, reply) => answer(one, deps, request, reply),
    });
  }
}

async function answer(
  one: Endpoint,
  deps: Deps,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const requestId = randomUUID();
  const started = performance.now();
  void reply.header('x-request-id', requestId).header('cache-control', 'no-store');
  try {
    const context = await admit(one, deps, request, reply, requestId);
    const key = keyOf(one, request, context.caller);
    if (key === null) {
      await send(reply, one.status, await one.run(context));
      return;
    }
    const earlier = await claim(deps, key);
    if (earlier !== null) {
      void reply.header('idempotent-replayed', 'true');
      await send(reply, earlier.status, earlier.answer);
      return;
    }
    let result: unknown;
    try {
      result = await one.run(context);
    } catch (error) {
      await releaseKey(deps.pool, key.caller, key.key);
      throw error;
    }
    // The work is done: an answer that wasn't kept is no reason to hide it.
    await keepAnswer(deps.pool, key.caller, key.key, one.status, withoutSecrets(result)).catch(
      (error: unknown) => {
        deps.logger.error({ err: error, request_id: requestId }, 'could not keep an answer');
      },
    );
    await send(reply, one.status, result);
  } catch (error) {
    const problem = toProblem(error, requestId);
    if (problem.code === 'internal') {
      deps.logger.error({ err: error, request_id: requestId }, 'a request failed');
    }
    await reply
      .code(problem.status)
      .header('content-type', 'application/problem+json')
      .send(problem);
  } finally {
    const ms = performance.now() - started;
    // The route, not the address: an address can hold a secret, such as an invitation.
    const { method, path: route } = one;
    deps.requestTimes.observe({ method, route, status: reply.statusCode }, ms / 1000);
    deps.logger.info(
      {
        request_id: requestId,
        method,
        route,
        status: reply.statusCode,
        ms: Math.round(ms),
      },
      'request',
    );
  }
}

async function send(reply: FastifyReply, status: number, result: unknown): Promise<void> {
  if (status === 204) await reply.code(204).send();
  else await reply.code(status).send(result);
}

interface Key {
  caller: string;
  key: string;
  route: string;
}

/** Safe retries (LLD 6 §1): a POST of somebody known, with the header. */
function keyOf(one: Endpoint, request: FastifyRequest, caller: Caller | null): Key | null {
  const header = request.headers['idempotency-key'];
  if (one.method !== 'POST' || caller === null || header === undefined) return null;
  if (typeof header !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(header)) {
    throw new ProblemError(
      'invalid_request',
      'An Idempotency-Key is 1 to 200 visible ASCII characters.',
      ['Idempotency-Key'],
    );
  }
  return {
    caller: caller.kind === 'person' ? caller.personId : caller.tokenId,
    key: header,
    route: `${one.method} ${request.url.split('?')[0] ?? ''}`,
  };
}

/** A minute and a little more: as long as the longest `?wait`. */
const LONGEST_WAIT_MS = 65_000;

/** Null: this request may go on. Otherwise the first answer, again. */
async function claim(
  { pool }: Deps,
  key: Key,
): Promise<{ status: number; answer: unknown } | null> {
  const until = performance.now() + LONGEST_WAIT_MS;
  for (;;) {
    const found = await claimKey(pool, key.caller, key.key, key.route);
    switch (found.kind) {
      case 'go':
        return null;
      case 'replay':
        return found;
      case 'other_request':
        throw new ProblemError(
          'invalid_request',
          'This Idempotency-Key was used for another request. Use a new one.',
          ['Idempotency-Key'],
        );
      case 'busy':
        if (performance.now() > until) {
          throw new ProblemError('in_progress', 'Try again in a minute.', ['Idempotency-Key']);
        }
        await sleep(250);
    }
  }
}

/** Shown once, never kept: passwords, new tokens and invitation links (ADR-026). */
const SECRET_FIELDS = new Set(['password', 'token', 'link']);

export function withoutSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutSecrets);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name]) => !SECRET_FIELDS.has(name))
      .map(([name, inner]) => [name, withoutSecrets(inner)]),
  );
}

/** Who calls, whether they may, and about which source. Throws the problem if not. */
async function admit(
  one: Endpoint,
  deps: Deps,
  request: FastifyRequest,
  reply: FastifyReply,
  requestId: string,
): Promise<Context<unknown, unknown, unknown>> {
  const { caller, sessionToken } = await identify(deps, request);
  const context: Context<unknown, unknown, unknown> = {
    params: request.params,
    query: request.query,
    body: request.body,
    caller,
    sourceId: null,
    sessionToken,
    deps,
    requestId,
    ip: request.ip,
    setCookie: (value, maxAge) => {
      void reply.header('set-cookie', cookie(deps, value, maxAge));
    },
    download: (filename) => {
      // Ours only: letters, digits, dots and dashes, so the header needs no quoting rules.
      if (!/^[\w.-]+$/.test(filename)) throw new Error('a file name of ours has odd characters');
      void reply.header('content-disposition', `attachment; filename="${filename}"`);
    },
  };
  if (one.access === 'public') return context;
  if (!caller) throw new ProblemError('not_signed_in', 'Sign in, or send a token.');
  if (caller.kind === 'token') {
    if (!one.token || one.access === 'person' || one.access === 'admin') {
      throw new ProblemError('role_too_low', 'A token can’t do this. Sign in as a person.');
    }
    if (!deps.limits.perToken.allows(caller.tokenId)) {
      throw new ProblemError(
        'too_many_requests',
        'This token sent too many requests. Wait a minute.',
      );
    }
    deps.limits.perToken.count(caller.tokenId);
  } else if (sessionToken !== null && request.method !== 'GET' && !hasRequestHeader(request)) {
    throw new ProblemError(
      'invalid_request',
      'Send the header X-Decoyline-Request: 1 with every change.',
    );
  }
  if (one.access === 'person') return context;

  if (one.scope === null) {
    if (one.access === 'admin' && !isAdmin(caller)) {
      throw new ProblemError('role_too_low', 'Only an admin can do this.');
    }
    return context;
  }
  const id = (request.params as Record<string, unknown> | undefined)?.id;
  if (!ids.safeParse(id).success) throw notFound();
  const sourceId = await sourceOf(deps.pool, one.scope, id as string);
  const role = sourceId === undefined ? undefined : roleOn(caller, sourceId);
  if (sourceId === undefined || role === undefined) throw notFound();
  if (RANK[role] < RANK[one.access]) {
    throw new ProblemError('role_too_low', `This needs the ${one.access} role on this source.`);
  }
  return { ...context, sourceId };
}

const isAdmin = (caller: Caller): boolean => caller.kind === 'person' && caller.isAdmin;

/** The role of a caller on a source, or nothing if they can't see it. */
export function roleOn(caller: Caller, sourceId: string): SourceRole | 'admin' | undefined {
  if (caller.kind === 'token') return caller.sourceId === sourceId ? caller.role : undefined;
  if (caller.isAdmin) return 'admin';
  return caller.roles.get(sourceId);
}

/** A token wins over a cookie: a machine never has a session. */
async function identify(
  { pool }: Deps,
  request: FastifyRequest,
): Promise<{ caller: Caller | null; sessionToken: string | null }> {
  const authorization = request.headers.authorization;
  if (authorization !== undefined) {
    const token = /^Bearer (\S+)$/.exec(authorization)?.[1];
    if (token === undefined || !token.startsWith(TOKEN_PREFIX)) {
      throw new ProblemError('not_signed_in', 'Send a token as Authorization: Bearer dl_…');
    }
    const found = await findTokenCaller(pool, hashOf(token));
    if (found === 'expired') {
      throw new ProblemError('token_expired', 'This token has expired or was revoked.');
    }
    if (!found) throw new ProblemError('not_signed_in', 'This token isn’t known.');
    return { caller: found, sessionToken: null };
  }
  const sessionToken = cookieValue(request.headers.cookie, SESSION_COOKIE);
  if (sessionToken === null) return { caller: null, sessionToken: null };
  const caller = await findSessionCaller(pool, hashOf(sessionToken));
  return { caller: caller ?? null, sessionToken: caller ? sessionToken : null };
}

const hasRequestHeader = (request: FastifyRequest) => request.headers[REQUEST_HEADER] === '1';

export function cookieValue(header: string | undefined, name: string): string | null {
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

/** `Secure` everywhere but a plain-HTTP address used for development. */
function cookie({ settings }: Deps, value: string, maxAgeSeconds: number): string {
  const secure = new URL(settings.PUBLIC_URL).protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax${secure}`;
}

export function toProblem(error: unknown, requestId: string): Problem {
  const known = translate(error);
  const code: ProblemCode = known?.code ?? 'internal';
  const [status, title] = PROBLEMS[code];
  return {
    type: problemType(code),
    title,
    status,
    code,
    detail: known?.message ?? 'The log of the API says more, under this request id.',
    subjects: [...(known?.subjects ?? [])],
    request_id: requestId,
  };
}
