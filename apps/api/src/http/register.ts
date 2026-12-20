import { randomUUID } from 'node:crypto';

import { PROBLEMS, problemType } from '@decoyline/contracts';
import type { Problem, ProblemCode } from '@decoyline/contracts';
import { findSessionCaller, findTokenCaller, sourceOf } from '@decoyline/db';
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
    const result = await one.run(context);
    if (one.status === 204) await reply.code(204).send();
    else await reply.code(one.status).send(result);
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
    // The route, not the address: an address can hold a secret, such as an invitation.
    deps.logger.info(
      {
        request_id: requestId,
        method: one.method,
        route: one.path,
        status: reply.statusCode,
        ms: Math.round(performance.now() - started),
      },
      'request',
    );
  }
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
