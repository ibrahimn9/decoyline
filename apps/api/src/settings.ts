import { readSettings, settingsSchema } from '@decoyline/runtime';

const schema = settingsSchema(
  'DATABASE_URL',
  'SEAL_PUBLIC_KEY',
  'PUBLIC_URL',
  'COPIES_PUBLIC_HOST',
  'COPIES_PUBLIC_PORT',
  'PORT',
  'WEB_DIR',
  'METRICS_PORT',
  'LOG_LEVEL',
);

export type ApiSettings = ReturnType<typeof readApiSettings>;

/** Only the worker may open secrets or run migrations (ADR-011, tech spec §4). */
const FORBIDDEN = ['SEAL_PRIVATE_KEY', 'SEAL_PRIVATE_KEY_FILE', 'DATABASE_MIGRATE_URL'];

export function readApiSettings(environment?: Record<string, string | undefined>) {
  return readSettings(schema, environment, { forbidden: FORBIDDEN });
}
