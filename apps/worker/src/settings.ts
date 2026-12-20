import { readSettings, settingsSchema } from '@decoyline/runtime';

const schema = settingsSchema('DATABASE_URL', 'SEAL_PRIVATE_KEY_FILE', 'LOG_LEVEL');

export function readWorkerSettings(environment?: Record<string, string | undefined>) {
  return readSettings(schema, environment, { forbidden: ['DATABASE_MIGRATE_URL'] });
}
