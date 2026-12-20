import { connectPool } from '@decoyline/db';
import { createLogger, settingsOrExit, stopOnSignal } from '@decoyline/runtime';
import { readSealKeys, SecretError } from '@decoyline/runtime/secrets';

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

const worker = await startWorker(
  {
    pool,
    keys,
    logger,
    now: () => new Date(),
    copiesUrl: settings.COPIES_URL,
    room: new Room(settings.COPIES_DISK_GB * 1_000_000_000),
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
logger.info('worker started');

stopOnSignal(logger, async () => {
  await worker.stop();
  await pool.end();
});
