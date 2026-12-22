import { randomBytes } from 'node:crypto';

import { fingerprinter, FingerprintSet, wordsFingerprinter } from './hash.ts';
import type { Fingerprint } from './hash.ts';
import { compact, digitRuns, pairsToKeep, phoneForms, runsOf, wordsOf } from './texts.ts';
import { isReserved } from '../mask/index.ts';
import type { MaskKind } from '../mask/index.ts';

/** Fingerprints held at most: about 400 MB, and up to 700 MB while the sets grow (ADR-004). */
export const MOST_FINGERPRINTS = 50_000_000;

export class TooManyOriginalsError extends Error {
  override readonly name = 'TooManyOriginalsError';
}

/** How a text of the master matched. A name can match by chance, the rest can't (LLD 5 §2). */
export interface Hit {
  name: boolean;
  other: boolean;
}

/** What was collected, for the report. */
export interface Collected {
  fingerprints: number;
  /** Masked values that are searched for. */
  searched: number;
  /** Not searched for, because they would match by chance (BR-37). */
  short: number;
  common: number;
}

const FEWEST_CHARACTERS = 4;
const RUN = 5;

/**
 * What the leak check remembers of the originals: fingerprints made with numbers that exist for
 * this refresh only, in this process only (ADR-010).
 */
export class Fingerprints {
  readonly #names = new FingerprintSet();
  readonly #others = new FingerprintSet();
  readonly #print: (text: string) => Fingerprint;
  readonly #printWords: (words: readonly string[], from: number, to: number) => Fingerprint;
  readonly #most: number;
  #searched = 0;
  #short = 0;
  #common = 0;

  constructor(most = MOST_FINGERPRINTS, seeds?: readonly [number, number]) {
    const random = randomBytes(8);
    const secret = seeds ?? [random.readUInt32BE(0), random.readUInt32BE(4)];
    this.#print = fingerprinter(secret);
    this.#printWords = wordsFingerprinter(secret);
    this.#most = most;
  }

  get collected(): Collected {
    return {
      fingerprints: this.#names.size + this.#others.size,
      searched: this.#searched,
      short: this.#short,
      common: this.#common,
    };
  }

  /** Called with every original that gets a fake. */
  collect(kind: MaskKind, original: string): void {
    const text = original.trim();
    if (text === '') return;
    if (text.length < FEWEST_CHARACTERS) {
      this.#short += 1;
      return;
    }
    const before = this.#searched;
    for (const form of this.#formsOf(kind, text)) {
      (NAMES.has(kind) ? this.#names : this.#others).add(this.#print(form));
      this.#searched = before + 1;
    }
    if (this.#searched === before) this.#common += 1;
  }

  /** A check that forgets some originals proves nothing, so the refresh stops instead. */
  refuseIfTooMany(): void {
    if (this.#names.size + this.#others.size <= this.#most) return;
    throw new TooManyOriginalsError(
      `There are more than ${this.#most.toLocaleString('en-US')} originals for the leak check to remember. Take a smaller slice.`,
    );
  }

  #formsOf(kind: MaskKind, text: string): Iterable<string> {
    // It is nobody's, and our fakes use it: a test card, an address for documentation…
    if (isReserved(kind, text)) return [];
    switch (kind) {
      case 'email':
      case 'url':
      case 'ip':
        return [text.toLowerCase()];
      case 'identifier':
        return isDistinctive(text) ? [text.toLowerCase()] : [];
      case 'phone':
        return phoneForms(text).map((digits) => `#${digits}`);
      case 'card':
        return [`#${text.replace(/\D/g, '')}`];
      case 'iban':
        return [compact(text)];
      case 'name': {
        const words = wordsOf(text);
        return words.length < 2 ? [] : [words.join(' '), ...pairsToKeep(words)];
      }
      case 'company': {
        const words = wordsOf(text);
        return words.length < 2 ? [] : [words.join(' ')];
      }
      case 'address': {
        // A city or a postcode alone says nothing about a person, and `de la` is in every text.
        const words = wordsOf(text);
        if (words.length < 3 || !/\d/.test(text)) return [];
        const runs = [...runsOf(words, 4)].filter((run) => /\d/.test(run));
        return [words.join(' '), ...runs];
      }
      case 'free_text':
        return runsOf(wordsOf(text), RUN);
      case 'amount':
      case 'blank':
      case 'date':
      case 'date_of_birth':
      case 'json':
        return [];
    }
  }

  /**
   * Only the whole value, for a type that can't hold a sentence, such as `uuid`. Its digits would
   * meet some phone number's digits by chance, once there are millions of both.
   */
  findWhole(text: string): Hit {
    const form = text.trim().toLowerCase();
    if (form.length < FEWEST_CHARACTERS || this.#others.size === 0)
      return { name: false, other: false };
    return { name: false, other: this.#others.has(this.#print(form)) };
  }

  /** Looks for originals anywhere in this text: the whole value, its words, pairs and runs. */
  find(text: string): Hit {
    const hit: Hit = { name: false, other: false };
    if (text.length < FEWEST_CHARACTERS) return hit;
    const other = (form: string) => {
      hit.other ||= this.#others.has(this.#print(form));
    };
    const words = wordsOf(text);
    if (this.#others.size > 0) {
      const lower = text.toLowerCase();
      other(lower.trim());
      for (const piece of lower.split(/\s+/)) {
        other(piece);
        const bare = piece.replace(AROUND, '');
        if (bare !== piece) other(bare);
        // An id in a link, an address in `<…>`, a field in `a=b;c=d`.
        if (INSIDE.test(bare)) for (const inner of bare.split(BETWEEN)) other(inner);
      }
      for (let i = 0; i + RUN <= words.length; i += 1) {
        hit.other ||= this.#others.has(this.#printWords(words, i, i + RUN));
      }
      for (const digits of digitRuns(text)) other(`#${digits}`);
      for (const [found] of text.matchAll(IBAN)) {
        const account = compact(found);
        for (let length = 15; length <= Math.min(34, account.length); length += 1) {
          other(account.slice(0, length));
        }
      }
    }
    if (this.#names.size > 0 && words.length > 1) {
      for (let size = 2; size <= 5; size += 1) {
        for (let i = 0; i + size <= words.length; i += 1) {
          hit.name ||= this.#names.has(this.#printWords(words, i, i + size));
        }
      }
      if (words.length > 5 && words.length <= MOST_WORDS) {
        hit.name ||= this.#names.has(this.#printWords(words, 0, words.length));
      }
    }
    return hit;
  }
}

const MOST_WORDS = 20;
const AROUND = /^[^\p{L}\p{N}+]+|[^\p{L}\p{N}]+$/gu;
const INSIDE = /[^\p{L}\p{N}@._+-]/u;
const BETWEEN = /[^\p{L}\p{N}@._+-]+/u;
const IBAN = /(?<![A-Z0-9])[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]){11,30}/gi;

const NAMES: ReadonlySet<MaskKind> = new Set(['name', 'company', 'address']);

/** `STANDARD` or `2024` is an identifier somewhere and an ordinary word everywhere else. */
const isDistinctive = (text: string): boolean =>
  /^\d+$/.test(text) ? text.length >= 7 : /\d/.test(text) || text.length >= 12;
