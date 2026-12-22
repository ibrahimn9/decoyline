import { pageSchema, problemSchema } from '@decoyline/contracts';
import type { Problem, ProblemCode } from '@decoyline/contracts';
import type { z } from 'zod';

/** The API refused, and said why. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly problem: Problem;
  constructor(problem: Problem) {
    super(problem.detail);
    this.problem = problem;
  }
}

/** No answer, or one that isn't ours: a proxy's page, half an answer, an older API. */
export class NoAnswerError extends Error {
  override readonly name = 'NoAnswerError';
}

export const hasCode = (error: unknown, code: ProblemCode): error is ApiError =>
  error instanceof ApiError && error.problem.code === code;

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

async function ask(method: Method, path: string, body: unknown): Promise<unknown> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(path, {
      method,
      headers: {
        ...(method !== 'GET' && { 'x-decoyline-request': '1' }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    text = await response.text();
  } catch (error) {
    throw new NoAnswerError('Decoyline didn’t answer.', { cause: error });
  }
  let answer: unknown;
  try {
    answer = text === '' ? undefined : JSON.parse(text);
  } catch (error) {
    throw new NoAnswerError('The answer can’t be read.', { cause: error });
  }
  if (response.ok) return answer;
  const problem = problemSchema.safeParse(answer);
  if (!problem.success) throw new NoAnswerError(`Status ${response.status} without a reason.`);
  throw new ApiError(problem.data);
}

/** Asks the API and checks the answer, so that a screen never shows half of one (ADR-027). */
export async function call<S extends z.ZodType>(
  method: Method,
  path: string,
  schema: S,
  body?: unknown,
): Promise<z.output<S>> {
  const answer = schema.safeParse(await ask(method, path, body));
  if (!answer.success) {
    throw new NoAnswerError('The answer isn’t what this page expects. Reload it.', {
      cause: answer.error,
    });
  }
  return answer.data;
}

/** For endpoints that answer nothing. */
export async function send(method: Method, path: string, body?: unknown): Promise<void> {
  await ask(method, path, body);
}

/** Every item of a list, to the last page. */
export async function callAll<S extends z.ZodType>(
  path: string,
  item: S,
  limit = 200,
): Promise<z.output<S>[]> {
  const page = pageSchema(item);
  const items: z.output<S>[] = [];
  for (let after: string | null = ''; after !== null;) {
    const from = after === '' ? '' : `&after=${after}`;
    const answer: { items: z.output<S>[]; next: string | null } = await call(
      'GET',
      `${path}?limit=${String(limit)}${from}`,
      page,
    );
    items.push(...answer.items);
    after = answer.next;
  }
  return items;
}
