import { createLogger, settingsOrExit, stopOnSignal } from '@decoyline/runtime';

import { readWorkerSettings } from './settings.ts';

const settings = settingsOrExit(() => readWorkerSettings());
const logger = createLogger({ service: 'worker', level: settings.LOG_LEVEL });

// TODO(M2): connect to our database and run jobs. Until then there is nothing to do, and this
// timer only keeps the process running so that it can be started and stopped like a real one.
const idle = setInterval(() => undefined, 60_000);
logger.info('worker started, no jobs exist yet');

stopOnSignal(logger, () => {
  clearInterval(idle);
  return Promise.resolve();
});
