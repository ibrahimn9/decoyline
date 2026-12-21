import 'reflect-metadata';

import { randomUUID } from 'node:crypto';

import { Catch, HttpException, Module } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import type { NestApplicationOptions } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyReply } from 'fastify';

import { ENDPOINTS } from './endpoints/index.ts';
import type { Deps, Endpoint } from './http/endpoint.ts';
import { readPages, servePages } from './http/pages.ts';
import { ProblemError } from './http/problem.ts';
import { registerEndpoints, toProblem } from './http/register.ts';

@Module({})
class ApiModule {}

/**
 * What goes wrong before a route of ours runs: no route, a body that is too large or isn't JSON.
 * Our routes answer their own problems.
 */
@Catch()
class ProblemFilter implements ExceptionFilter {
  async catch(error: unknown, host: ArgumentsHost): Promise<void> {
    const status = error instanceof HttpException ? error.getStatus() : 500;
    const problem =
      status === 404
        ? new ProblemError('not_found', 'There is no such address.')
        : status === 413
          ? new ProblemError('invalid_request', 'The body is larger than 1 MB.')
          : status === 400 || status === 415
            ? new ProblemError('invalid_request', 'The body can’t be read as JSON.')
            : error;
    await answerProblem(host.switchToHttp().getResponse<FastifyReply>(), problem);
  }
}

async function answerProblem(reply: FastifyReply, problem: unknown): Promise<void> {
  const document = toProblem(problem, randomUUID());
  await reply
    .code(document.status)
    .header('content-type', 'application/problem+json')
    .send(document);
}

const noSuchAddress = (reply: FastifyReply) =>
  answerProblem(reply, new ProblemError('not_found', 'There is no such address.'));

// Nest's own logger would print errors as they are; ours removes values first (tech spec §3).
const options: Pick<NestApplicationOptions, 'logger' | 'abortOnError'> = {
  logger: false,
  abortOnError: false,
};

/** LLD 6 §4. */
const BODY_LIMIT = 1024 * 1024;

/**
 * Nest holds the server; the routes come from the endpoint table (ADR-026). Requests that reach no
 * route, or can't be read, get a problem document too.
 */
export async function createApi(
  deps: Deps,
  endpoints: readonly Endpoint[] = ENDPOINTS,
): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({ bodyLimit: BODY_LIMIT, trustProxy: false });
  const app = await NestFactory.create<NestFastifyApplication>(ApiModule, adapter, options);
  const server = app.getHttpAdapter().getInstance();
  registerEndpoints(server, endpoints, deps);
  if (deps.settings.WEB_DIR !== undefined) {
    servePages(server, await readPages(deps.settings.WEB_DIR), noSuchAddress);
  }
  app.useGlobalFilters(new ProblemFilter());
  return app;
}
