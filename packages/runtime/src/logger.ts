import { pino } from 'pino';
import type { DestinationStream, Logger } from 'pino';

import { describeError } from './errors.ts';

export type { Logger };

export interface LoggerOptions {
  service: string;
  level?: string;
  /** Where lines go; standard output when left out. Tests pass a stream. */
  destination?: DestinationStream;
}

/**
 * Structured logs. Errors go through describeError, because a PostgreSQL error can quote a row
 * (CLAUDE.md §6). Pass errors as `err` and never put a value from a source in a message.
 */
export function createLogger({ service, level = 'info', destination }: LoggerOptions): Logger {
  const options = {
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label: string) => ({ level: label }) },
    serializers: { err: describeError, error: describeError },
  };
  return destination ? pino(options, destination) : pino(options);
}
