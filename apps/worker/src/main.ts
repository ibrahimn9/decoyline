import { connectPool, ping } from '@decoyline/db';
import {
  answersWithin,
  createLogger,
  processRegistry,
  settingsOrExit,
  startMetricsServer,
  stopOnSignal,
} from '@decoyline/runtime';
import { readSealKeys, SecretError } from '@decoyline/runtime/secrets';

import { watchState, WorkerMetrics } from './metrics.ts';
import { Room } from './room.ts';
import { readWorkerSettings } from './settings.ts';
import { startWorker } from './worker.ts';

const settings = settingsOrExit(() => readWorkerSettings());
const logger = createLogger({ service: 'worker', level: settings.LOG_LEVEL });

const keys = await readSealKeys(settings.SEAL_PRIVATE_KEY_FILE).catch((error: unknown) => {
  if (!(error instanceof SecretError)) throw error;
  process.stderr.write(`Invalid settings:\n  SEAL_PRIVATE_KEY_FILE: ${error.message}\n`);
  process.exit(1);
});
const pool = connectPool(settings.DATABASE_URL, {
  max: 12,
  onIdleError: (error) => {
    logger.warn({ err: error }, 'lost a connection to our database');
  },
});

const diskBytes = settings.COPIES_DISK_GB * 1_000_000_000;
const registry = processRegistry();
const state = { isWorking: false };
// Before the worker starts: it may have to wait for another one, and then it lives but isn't ready.
const metricsServer = await startMetricsServer({
  port: settings.METRICS_PORT,
  registry,
  beforeMetrics: watchState(registry, { pool, copiesUrl: settings.COPIES_URL, diskBytes, logger }),
  isReady: () =>
    state.isWorking ? answersWithin(2_000, () => ping(pool)) : Promise.resolve(false),
  logger,
});

const worker = await startWorker(
  {
    pool,
    keys,
    logger,
    now: () => new Date(),
    copiesUrl: settings.COPIES_URL,
    room: new Room(diskBytes),
    metrics: new WorkerMetrics(registry),
    toolsDirectory: settings.PG_TOOLS_DIR,
  },
  {
    onLost: () => {
      // Another worker may start now, and two would undo each other's work. The container
      // platform starts this one again.
      logger.fatal('lost the connection that makes this the only worker');
      process.exit(1);
    },
  },
);
state.isWorking = true;
logger.info({ metrics_port: metricsServer.port }, 'worker started');

stopOnSignal(logger, async () => {
  state.isWorking = false;
  await worker.stop();
  await metricsServer.stop();
  await pool.end();
});
