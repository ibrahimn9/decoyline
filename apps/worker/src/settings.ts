import { readSettings, settingsSchema } from '@decoyline/runtime';

const schema = settingsSchema(
  'DATABASE_URL',
  'SEAL_PRIVATE_KEY_FILE',
  'COPIES_URL',
  'COPIES_DISK_GB',
  'PG_TOOLS_DIR',
  'METRICS_PORT',
  'LOG_LEVEL',
);

export function readWorkerSettings(environment?: Record<string, string | undefined>) {
  return readSettings(schema, environment, { forbidden: ['DATABASE_MIGRATE_URL'] });
}
