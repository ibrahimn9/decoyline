import { inspect } from 'node:util';

const HIDDEN = '[original]';

/** The only way to the value. */
export let reveal: (original: Original) => string;

/**
 * A value read from a source. Printing, logging or converting it gives `[original]`, so a careless
 * line of code can't leak it (BR-31). Lint lets only detection, masking and the leak check import
 * `reveal`.
 */
export class Original {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  static {
    reveal = (original) => original.#value;
  }

  toString(): string {
    return HIDDEN;
  }

  toJSON(): string {
    return HIDDEN;
  }

  [Symbol.toPrimitive](): string {
    return HIDDEN;
  }

  [inspect.custom](): string {
    return HIDDEN;
  }
}
