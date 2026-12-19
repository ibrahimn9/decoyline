// `pnpm db:migrate`: brings our own database up to date and sets the two accounts' passwords.
import { createLogger, readSettings, settingsOrExit, settingsSchema } from '@decoyline/runtime';

import { migrate } from '../migrate.ts';

const schema = settingsSchema(
  'DATABASE_MIGRATE_URL',
  'DATABASE_API_PASSWORD',
  'DATABASE_WORKER_PASSWORD',
  'LOG_LEVEL',
);
const settings = settingsOrExit(() => readSettings(schema));
const logger = createLogger({ service: 'migrate', level: settings.LOG_LEVEL });

try {
  const result = await migrate({
    url: settings.DATABASE_MIGRATE_URL,
    passwords: {
      api: settings.DATABASE_API_PASSWORD,
      worker: settings.DATABASE_WORKER_PASSWORD,
    },
  });
  logger.info(result, 'our database is up to date');
} catch (error) {
  logger.error({ err: error }, 'migration failed');
  process.exitCode = 1;
}
