import { expect, it } from 'vitest';

import { readWorkerSettings } from '../src/settings.ts';

it('needs our database and refuses the migration account', () => {
  const environment = {
    DATABASE_URL: 'postgres://u:p@localhost/d',
    SEAL_PRIVATE_KEY_FILE: '/run/secrets/seal',
    COPIES_URL: 'postgres://u:p@copies/postgres',
    COPIES_DISK_GB: '50',
    METRICS_PORT: '9101',
  };
  expect(readWorkerSettings(environment)).toEqual({
    ...environment,
    COPIES_DISK_GB: 50,
    METRICS_PORT: 9101,
    PG_TOOLS_DIR: '/usr/lib/postgresql',
    LOG_LEVEL: 'info',
  });
  expect(() => readWorkerSettings({ ...environment, COPIES_DISK_GB: '9' })).toThrow(
    /COPIES_DISK_GB: /,
  );
  expect(() => readWorkerSettings({})).toThrow(
    /DATABASE_URL: is required\n {2}SEAL_PRIVATE_KEY_FILE: is required\n {2}COPIES_URL: is required/,
  );
  expect(() =>
    readWorkerSettings({ ...environment, DATABASE_MIGRATE_URL: 'postgres://u:p@localhost/d' }),
  ).toThrow(/DATABASE_MIGRATE_URL: must not be given/);
});
