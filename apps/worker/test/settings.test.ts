import { expect, it } from 'vitest';

import { readWorkerSettings } from '../src/settings.ts';

it('needs our database and refuses the migration account', () => {
  const environment = {
    DATABASE_URL: 'postgres://u:p@localhost/d',
    SEAL_PRIVATE_KEY_FILE: '/run/secrets/seal',
  };
  expect(readWorkerSettings(environment)).toEqual({ ...environment, LOG_LEVEL: 'info' });
  expect(() => readWorkerSettings({})).toThrow(
    /DATABASE_URL: is required\n {2}SEAL_PRIVATE_KEY_FILE: is required/,
  );
  expect(() =>
    readWorkerSettings({ ...environment, DATABASE_MIGRATE_URL: 'postgres://u:p@localhost/d' }),
  ).toThrow(/DATABASE_MIGRATE_URL: must not be given/);
});
