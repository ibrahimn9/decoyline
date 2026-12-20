/** What may be logged about an error. */
export interface SafeError {
  type: string;
  message?: string;
  stack?: string[];
  code?: string;
  schema?: string;
  table?: string;
  column?: string;
  constraint?: string;
  cause?: SafeError;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

/**
 * An error from PostgreSQL keeps only its code and the names involved: its message, detail,
 * hint and context can contain row values, as in `Key (email)=(…) already exists` (tech spec §3).
 * Our own errors keep their message, because we write those without values.
 */
export function describeError(error: unknown, depth = 0): SafeError {
  if (!(error instanceof Error)) return { type: typeof error };

  const safe: SafeError = { type: error.name };
  const source = error as Error & Record<string, unknown>;
  const set = (key: 'code' | 'schema' | 'table' | 'column' | 'constraint') => {
    const value = text(source[key]);
    if (value !== undefined) safe[key] = value;
  };

  set('code');
  if (isDatabaseError(source)) {
    set('schema');
    set('table');
    set('column');
    set('constraint');
  } else {
    // JSON.parse quotes the text it was given.
    if (!(error instanceof SyntaxError)) safe.message = error.message;
    const lines = error.stack?.split('\n').filter((line) => /^\s+at /.test(line));
    if (lines?.length) safe.stack = lines.map((line) => line.trim());
  }
  if (error.cause !== undefined && depth < 5) safe.cause = describeError(error.cause, depth + 1);
  return safe;
}

/** `pg` gives every server error a severity and a five-character SQLSTATE. */
function isDatabaseError(error: Record<string, unknown>): boolean {
  return (
    'severity' in error || (typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code))
  );
}
