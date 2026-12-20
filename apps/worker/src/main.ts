import { connectPool } from '@decoyline/db';
import { createLogger, settingsOrExit, stopOnSignal } from '@decoyline/runtime';
import { readSealKeys, SecretError } from '@decoyline/runtime/secrets';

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
  max: 6,
  onIdleError: (error) => {
    logger.warn({ err: error }, 'lost a connection to our database');
  },
});

const runner = await startWorker({ pool, keys, logger, now: () => new Date() });
logger.info('worker started');

stopOnSignal(logger, async () => {
  await runner.stop();
  await pool.end();
});
