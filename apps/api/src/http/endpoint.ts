import type { Caller, Pool } from '@decoyline/db';
import type { Logger } from '@decoyline/runtime';
import type { z } from 'zod';

import type { ApiSettings } from '../settings.ts';
import type { Limits } from './limits.ts';
import type { RequestTimes } from './metrics.ts';

/**
 * Who may call (LLD 6 §2). `person`: anybody signed in. `developer`, `reviewer`: that role on the
 * source of the request, or higher; without a source, any role anywhere. `admin`: global.
 */
export type Access = 'public' | 'person' | 'developer' | 'reviewer' | 'admin';

/** What the `:id` of a path names. Its source decides who may see it (ADR-026). */
export type Scope = 'source' | 'column' | 'object' | 'link' | 'plan' | 'refresh' | 'copy' | 'token';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface Deps {
  pool: Pool;
  settings: ApiSettings;
  logger: Logger;
  limits: Limits;
  requestTimes: RequestTimes;
}

export interface Context<P, Q, B> {
  params: P;
  query: Q;
  body: B;
  /** Null only for public endpoints. */
  caller: Caller | null;
  /** The source the request is about, once access was checked. */
  sourceId: string | null;
  /** The session of the person, as the cookie gave it. */
  sessionToken: string | null;
  deps: Deps;
  requestId: string;
  ip: string;
  setCookie: (value: string, maxAgeSeconds: number) => void;
  /** Asks the browser to keep the answer as a file with this name. */
  download: (filename: string) => void;
}

interface Spec<P, Q, B, A> {
  method: Method;
  path: string;
  summary: string;
  access: Access;
  /** A token may call it (T in LLD 6 §2). */
  token?: boolean;
  scope?: Scope;
  params?: z.ZodType<P>;
  query?: z.ZodType<Q>;
  body?: z.ZodType<B>;
  answer: z.ZodType<A>;
  /** 200 when left out. */
  status?: number;
  handle: (context: Context<P, Q, B>) => Promise<A>;
}

/** An endpoint with its types erased, so that all of them fit in one table. */
export interface Endpoint {
  method: Method;
  path: string;
  summary: string;
  access: Access;
  token: boolean;
  scope: Scope | null;
  status: number;
  schemas: { params?: z.ZodType; query?: z.ZodType; body?: z.ZodType; answer: z.ZodType };
  /** Parses the input, handles it and parses the answer, which drops whatever isn't declared. */
  run: (context: Context<unknown, unknown, unknown>) => Promise<unknown>;
}

export function endpoint<
  P = Record<string, never>,
  Q = Record<string, never>,
  B = undefined,
  A = unknown,
>(spec: Spec<P, Q, B, A>): Endpoint {
  const { params, query, body, answer } = spec;
  return {
    method: spec.method,
    path: spec.path,
    summary: spec.summary,
    access: spec.access,
    token: spec.token ?? false,
    scope: spec.scope ?? null,
    status: spec.status ?? 200,
    schemas: {
      answer,
      ...(params && { params }),
      ...(query && { query }),
      ...(body && { body }),
    },
    run: async (context) => {
      const typed: Context<P, Q, B> = {
        ...context,
        params: (params ? params.parse(context.params) : {}) as P,
        query: (query ? query.parse(context.query ?? {}) : {}) as Q,
        body: (body ? body.parse(context.body ?? {}) : undefined) as B,
      };
      return answer.parse(await spec.handle(typed));
    },
  };
}
