/**
 * A value that can't be masked. It fails the refresh; the original is never used instead. The
 * message names no value: whoever catches it adds the column.
 */
export class MaskError extends Error {
  override readonly name = 'MaskError';
}
