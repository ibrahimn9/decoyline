import { connectPool } from '@decoyline/db';
import { createLogger, settingsOrExit, stopOnSignal } from '@decoyline/runtime';

import { createApi } from './app.ts';
import { welcomeFirstAdmin } from './endpoints/session.ts';
import { createLimits } from './http/limits.ts';
import { readApiSettings } from './settings.ts';

const settings = settingsOrExit(() => readApiSettings());
const logger = createLogger({ service: 'api', level: settings.LOG_LEVEL });
const pool = connectPool(settings.DATABASE_URL, {
  max: 10,
  onIdleError: (error) => {
    logger.warn({ err: error }, 'lost a connection to our database');
  },
});

const deps = { pool, settings, logger, limits: createLimits() };
await welcomeFirstAdmin(deps);
const api = await createApi(deps);
await api.listen(settings.PORT, '0.0.0.0');
logger.info({ port: settings.PORT }, 'api started');

// Closing stops new requests and lets the current ones finish (tech spec §5).
stopOnSignal(logger, async () => {
  await api.close();
  await pool.end();
});
