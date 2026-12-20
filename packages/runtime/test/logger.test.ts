import { describe, expect, it } from 'vitest';

import { createLogger } from '../src/index.ts';

function capture() {
  const lines: string[] = [];
  const logger = createLogger({
    service: 'test',
    destination: { write: (line: string) => void lines.push(line) },
  });
  return { logger, output: () => lines.join('') };
}

/** The shape `pg` gives a server error, with a value in every field that can hold one. */
const databaseError = () =>
  Object.assign(new Error('invalid input syntax: "secret-value"'), {
    name: 'error',
    severity: 'ERROR',
    code: '23505',
    detail: 'Key (email)=(secret-value) already exists.',
    hint: 'secret-value',
    where: 'COPY customers, line 1: "secret-value"',
    internalQuery: "SELECT 'secret-value'",
    schema: 'public',
    table: 'customers',
    column: 'email',
    constraint: 'customers_email_key',
  });

describe('logger (tech spec §3, BR-31)', () => {
  it('keeps only names and the code of a PostgreSQL error', () => {
    const { logger, output } = capture();
    logger.error({ err: databaseError() }, 'copy failed');
    expect(output()).not.toContain('secret-value');
    expect(JSON.parse(output())).toMatchObject({
      level: 'error',
      service: 'test',
      msg: 'copy failed',
      err: {
        code: '23505',
        schema: 'public',
        table: 'customers',
        column: 'email',
        constraint: 'customers_email_key',
      },
    });
  });

  it('does the same when the error is all there is to log', () => {
    const { logger, output } = capture();
    logger.error(databaseError());
    logger.error({ err: databaseError() });
    logger.child({ job: 1 }).error({ err: databaseError() });
    expect(output().trim().split('\n')).toHaveLength(3);
    expect(output()).toContain('23505');
    expect(output()).not.toContain('secret-value');
  });

  it('does the same for a database error inside another error', () => {
    const { logger, output } = capture();
    logger.error({ err: new Error('migration 0001 failed', { cause: databaseError() }) });
    expect(output()).toContain('migration 0001 failed');
    expect(output()).toContain('23505');
    expect(output()).not.toContain('secret-value');
  });

  it('does not print the text that could not be parsed', () => {
    const { logger, output } = capture();
    try {
      JSON.parse('secret-value');
    } catch (error) {
      logger.error({ err: error });
    }
    expect(output()).toContain('SyntaxError');
    expect(output()).not.toContain('secret-value');
  });

  it('does not print a thrown value that is not an error', () => {
    const { logger, output } = capture();
    logger.error({ err: 'secret-value' });
    expect(output()).not.toContain('secret-value');
  });
});
