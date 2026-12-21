import { connectPool, ping } from '@decoyline/db';
import {
  answersWithin,
  createLogger,
  processRegistry,
  settingsOrExit,
  startMetricsServer,
  stopOnSignal,
} from '@decoyline/runtime';

import { createApi } from './app.ts';
import { welcomeFirstAdmin } from './endpoints/session.ts';
import { createLimits } from './http/limits.ts';
import { requestTimes } from './http/metrics.ts';
import { readApiSettings } from './settings.ts';

const settings = settingsOrExit(() => readApiSettings());
const logger = createLogger({ service: 'api', level: settings.LOG_LEVEL });
const pool = connectPool(settings.DATABASE_URL, {
  max: 10,
  onIdleError: (error) => {
    logger.warn({ err: error }, 'lost a connection to our database');
  },
});

const registry = processRegistry();
const deps = {
  pool,
  settings,
  logger,
  limits: createLimits(),
  requestTimes: requestTimes(registry),
};
await welcomeFirstAdmin(deps);
const api = await createApi(deps);
await api.listen(settings.PORT, '0.0.0.0');
const metricsServer = await startMetricsServer({
  port: settings.METRICS_PORT,
  registry,
  isReady: () => answersWithin(2_000, () => ping(pool)),
  logger,
});
logger.info({ port: settings.PORT, metrics_port: metricsServer.port }, 'api started');

// Closing stops new requests and lets the current ones finish (tech spec §5).
stopOnSignal(logger, async () => {
  await api.close();
  await metricsServer.stop();
  await pool.end();
});
