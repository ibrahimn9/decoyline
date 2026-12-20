import { pino } from 'pino';
import type { DestinationStream, Logger, LoggerOptions as PinoOptions } from 'pino';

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
  const options: PinoOptions = {
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    hooks: {
      // Without a message, pino takes the error's own as the text of the line, unfiltered.
      logMethod(args, method) {
        const [first, message, ...rest] = args as [unknown, string?, ...unknown[]];
        const error = first instanceof Error ? first : (first as { err?: unknown } | null)?.err;
        if (error === undefined) {
          method.apply(this, args);
          return;
        }
        const fields = first instanceof Error ? { err: first } : first;
        method.apply(this, [fields, message ?? 'error', ...rest] as typeof args);
      },
    },
    formatters: { level: (label: string) => ({ level: label }) },
    serializers: { err: describeError, error: describeError },
  };
  return destination ? pino(options, destination) : pino(options);
}
