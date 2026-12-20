import type { ProblemCode } from '@decoyline/contracts';

/**
 * An answer that isn't a success, as a problem document (LLD 6 §1). The detail is ours: it may
 * name tables and columns, never a value from a source.
 */
export class ProblemError extends Error {
  override readonly name = 'ProblemError';
  readonly code: ProblemCode;
  readonly subjects: readonly string[];

  constructor(code: ProblemCode, detail: string, subjects: readonly string[] = []) {
    super(detail);
    this.code = code;
    this.subjects = subjects;
  }
}

export const notFound = () =>
  new ProblemError('not_found', 'This doesn’t exist, or you can’t see it.');
