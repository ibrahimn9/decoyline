/**
 * A set of 64-bit fingerprints, 8 bytes each in typed arrays: the originals themselves are never
 * held (ADR-010). Two texts with the same fingerprint are one in 2^64, so a hit needs no second look.
 */
export class FingerprintSet {
  readonly #parts: Part[] = Array.from({ length: PARTS }, () => new Part());
  #size = 0;

  get size(): number {
    return this.#size;
  }

  add({ high, low }: Readonly<Fingerprint>): void {
    if (this.#parts[high >>> PART_SHIFT]?.add(high, low)) this.#size += 1;
  }

  has({ high, low }: Readonly<Fingerprint>): boolean {
    return this.#parts[high >>> PART_SHIFT]?.has(high, low) ?? false;
  }
}

export interface Fingerprint {
  /** Both from 0 up to 2^32. */
  high: number;
  low: number;
}

/** Each part grows on its own, so growing never needs twice the memory of the whole set. */
const PARTS = 256;
const PART_SHIFT = 24;

class Part {
  #slots = new Uint32Array(2 * 16);
  #size = 0;

  add(high: number, low: number): boolean {
    if (4 * (this.#size + 1) > 3 * (this.#slots.length / 2)) this.#grow();
    const at = this.#find(high, low);
    if (this.#slots[at] !== 0 || this.#slots[at + 1] !== 0) return false;
    this.#slots[at] = high;
    this.#slots[at + 1] = low;
    this.#size += 1;
    return true;
  }

  has(high: number, low: number): boolean {
    const at = this.#find(high, low);
    return this.#slots[at] !== 0 || this.#slots[at + 1] !== 0;
  }

  /** Where this fingerprint is, or the free place where it would go. */
  #find(high: number, low: number): number {
    const slots = this.#slots;
    const mask = slots.length / 2 - 1;
    for (let place = low & mask; ; place = (place + 1) & mask) {
      const at = 2 * place;
      const a = slots[at];
      const b = slots[at + 1];
      if ((a === high && b === low) || (a === 0 && b === 0)) return at;
    }
  }

  #grow(): void {
    const old = this.#slots;
    this.#slots = new Uint32Array(2 * old.length);
    for (let i = 0; i < old.length; i += 2) {
      const [high = 0, low = 0] = [old[i], old[i + 1]];
      if (high === 0 && low === 0) continue;
      const at = this.#find(high, low);
      this.#slots[at] = high;
      this.#slots[at + 1] = low;
    }
  }
}

/**
 * Two 32-bit hashes of one text, mixed at the end, each started from a secret number. Fast, and
 * made for telling texts apart, not for hiding them: a fingerprint never leaves this process.
 * The answer is one object that is used again, because this runs many millions of times.
 */
export function fingerprinter(seeds: readonly [number, number]): (text: string) => Fingerprint {
  const words = wordsFingerprinter(seeds);
  const one = [''];
  return (text) => {
    one[0] = text;
    return words(one, 0, 1);
  };
}

/**
 * The fingerprint of `words.slice(from, to).join(' ')`, without making that text: the same one
 * `fingerprinter` gives it.
 */
export function wordsFingerprinter(
  seeds: readonly [number, number],
): (words: readonly string[], from: number, to: number) => Fingerprint {
  const answer: Fingerprint = { high: 0, low: 0 };
  const [first, second] = seeds;
  return (words, from, to) => {
    let a = 0xdeadbeef ^ first;
    let b = 0x41c6ce57 ^ second;
    let length = 0;
    for (let w = from; w < to; w += 1) {
      const word = words[w] ?? '';
      if (w > from) {
        a = Math.imul(a ^ SPACE, 2654435761);
        b = Math.imul(b ^ SPACE, 1597334677);
        a = (a << 13) | (a >>> 19);
        b = (b << 17) | (b >>> 15);
        length += 1;
      }
      for (let i = 0; i < word.length; i += 1) {
        const unit = word.charCodeAt(i);
        a = Math.imul(a ^ unit, 2654435761);
        b = Math.imul(b ^ unit, 1597334677);
        a = (a << 13) | (a >>> 19);
        b = (b << 17) | (b >>> 15);
      }
      length += word.length;
    }
    a = Math.imul(a ^ (a >>> 16) ^ length, 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16) ^ length, 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    answer.high = a >>> 0;
    // (0, 0) marks a free place.
    answer.low = b >>> 0 || 1;
    return answer;
  };
}

const SPACE = 32;
