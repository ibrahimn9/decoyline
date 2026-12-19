import { createLogger, settingsOrExit, stopOnSignal } from '@decoyline/runtime';

import { createApi } from './app.ts';
import { readApiSettings } from './settings.ts';

const settings = settingsOrExit(() => readApiSettings());
const logger = createLogger({ service: 'api', level: settings.LOG_LEVEL });

const api = await createApi();
await api.listen(settings.PORT, '0.0.0.0');
logger.info({ port: settings.PORT }, 'api started');

// Closing stops new requests and lets the current ones finish (tech spec §5).
stopOnSignal(logger, () => api.close());
