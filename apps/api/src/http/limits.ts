/** Counts tries within a window, in the memory of this process (ADR-026). */
export class Limiter {
  readonly #most: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #tries = new Map<string, number[]>();

  constructor(most: number, windowMs: number, now: () => number = Date.now) {
    this.#most = most;
    this.#windowMs = windowMs;
    this.#now = now;
  }

  /** Whether another try is allowed now. Doesn't count it. */
  allows(key: string): boolean {
    return this.#recent(key).length < this.#most;
  }

  count(key: string): void {
    const tries = this.#recent(key);
    tries.push(this.#now());
    this.#tries.set(key, tries);
  }

  forget(key: string): void {
    this.#tries.delete(key);
  }

  #recent(key: string): number[] {
    const since = this.#now() - this.#windowMs;
    const recent = (this.#tries.get(key) ?? []).filter((at) => at > since);
    if (recent.length === 0) this.#tries.delete(key);
    else this.#tries.set(key, recent);
    return recent;
  }
}

const MINUTE = 60_000;

/** LLD 6 §4. */
export interface Limits {
  signInPerAccount: Limiter;
  signInPerAddress: Limiter;
  perToken: Limiter;
}

export const createLimits = (now?: () => number): Limits => ({
  signInPerAccount: new Limiter(5, 15 * MINUTE, now),
  signInPerAddress: new Limiter(20, 15 * MINUTE, now),
  perToken: new Limiter(120, MINUTE, now),
});
