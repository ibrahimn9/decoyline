import { healthSchema } from '@decoyline/contracts';
import { expect, it } from 'vitest';

import { createApi } from '../src/app.ts';
import { readApiSettings } from '../src/settings.ts';

it('answers /healthz and nothing else', async () => {
  const api = await createApi();
  await api.init();
  try {
    const health = await api.inject({ method: 'GET', url: '/healthz' });
    expect(health.statusCode).toBe(200);
    expect(healthSchema.parse(health.json())).toEqual({ status: 'ok' });
    expect((await api.inject({ method: 'GET', url: '/v1/sources' })).statusCode).toBe(404);
  } finally {
    await api.close();
  }
});

it.each(['SEAL_PRIVATE_KEY', 'SEAL_PRIVATE_KEY_FILE', 'DATABASE_MIGRATE_URL'])(
  'refuses to start when it is given %s (ADR-011)',
  (name) => {
    const environment = { DATABASE_URL: 'postgres://u:p@localhost/d', PORT: '4100' };
    expect(readApiSettings(environment).PORT).toBe(4100);
    expect(() => readApiSettings({ ...environment, [name]: 'x' })).toThrow(
      `${name}: must not be given to this process`,
    );
  },
);
