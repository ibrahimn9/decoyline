import { healthSchema, problemSchema } from '@decoyline/contracts';
import { connectPool } from '@decoyline/db';
import { createLogger } from '@decoyline/runtime';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { createApi } from '../src/app.ts';
import { createLimits } from '../src/http/limits.ts';
import { readApiSettings } from '../src/settings.ts';
import { SETTINGS } from './support.ts';

// Nothing here reaches our database: the pool never connects.
const pool = connectPool(SETTINGS.DATABASE_URL, { max: 1, onIdleError: () => undefined });
const lines: string[] = [];
const api = await createApi({
  pool,
  settings: readApiSettings(SETTINGS),
  logger: createLogger({
    service: 'api',
    destination: { write: (line: string) => void lines.push(line) },
  }),
  limits: createLimits(),
});

beforeAll(async () => {
  await api.init();
});
afterAll(async () => {
  await api.close();
  await pool.end();
});

it('answers /healthz', async () => {
  const health = await api.inject({ method: 'GET', url: '/healthz' });
  expect(health.statusCode).toBe(200);
  expect(healthSchema.parse(health.json())).toEqual({ status: 'ok' });
  expect(health.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
});

it('answers a problem document for an address that doesn’t exist', async () => {
  const answer = await api.inject({ method: 'GET', url: '/v1/nothing' });
  expect(answer.statusCode).toBe(404);
  expect(answer.headers['content-type']).toMatch(/^application\/problem\+json/);
  expect(problemSchema.parse(answer.json())).toMatchObject({ code: 'not_found', status: 404 });
});

it('refuses a body that isn’t JSON, or is larger than 1 MB', async () => {
  const broken = await api.inject({
    method: 'POST',
    url: '/v1/session',
    headers: { 'content-type': 'application/json' },
    payload: '{"email": ',
  });
  expect(broken.statusCode).toBe(400);
  expect(problemSchema.parse(broken.json())).toMatchObject({ code: 'invalid_request' });
  const large = await api.inject({
    method: 'POST',
    url: '/v1/session',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ email: 'a@b.test', password: 'x'.repeat(1_100_000) }),
  });
  expect(large.statusCode).toBe(400);
  expect(problemSchema.parse(large.json()).detail).toBe('The body is larger than 1 MB.');
});

it('names the wrong fields, never what was sent', async () => {
  const answer = await api.inject({
    method: 'POST',
    url: '/v1/session',
    payload: { email: 'not-an-email-CANARY-sent', password: 7 },
  });
  expect(answer.statusCode).toBe(400);
  const problem = problemSchema.parse(answer.json());
  expect(problem.subjects).toEqual(['email', 'password']);
  expect(answer.body).not.toContain('CANARY');
  expect(lines.join('\n')).not.toContain('CANARY');
});

it.each(['SEAL_PRIVATE_KEY', 'SEAL_PRIVATE_KEY_FILE', 'DATABASE_MIGRATE_URL'])(
  'refuses to start when it is given %s (ADR-011)',
  (name) => {
    expect(readApiSettings(SETTINGS).PORT).toBe(4100);
    expect(() => readApiSettings({ ...SETTINGS, [name]: 'x' })).toThrow(
      `${name}: must not be given to this process`,
    );
  },
);

it('refuses a public key of the wrong size', () => {
  expect(() =>
    readApiSettings({ ...SETTINGS, SEAL_PUBLIC_KEY: Buffer.alloc(31).toString('base64') }),
  ).toThrow(/SEAL_PUBLIC_KEY: must be 32 bytes in base64/);
});
