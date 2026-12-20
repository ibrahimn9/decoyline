import type { Collected } from './fingerprints.ts';
import type { LeftOutObject } from '../structure/index.ts';

/** What a check looks for (LLD 5 §2, C1 to C6). */
export type FindingKind =
  /** An original, in any text. */
  | 'original'
  /** Something that looks like an email, a phone… in a kept column without a reason. */
  | 'pattern'
  /** A value where nothing may be. */
  | 'not_empty'
  | 'link'
  | 'rows'
  | 'object'
  | 'definition';

/** Places and counts, never a value (BR-31). */
export interface Finding {
  kind: FindingKind;
  place: string;
  message: string;
  count: number;
}

export interface LeakReport {
  passed: boolean;
  findings: Finding[];
  columns: { masked: number; kept: number; leftOut: number; computed: number };
  rows: number;
  /** Texts that were read and compared. */
  values: number;
  originals: Collected;
  /** Kept columns where names were found and a person allowed them (BR-39). */
  allowed: { place: string; count: number }[];
  /** Worth knowing, and no reason to stop. */
  notes: string[];
  /** Parts of JSON values that were left out because nobody reviewed them (ADR-021). */
  jsonLosses: { place: string; values: number; keys: number }[];
  emptiedLinks: { table: string; count: number }[];
  /** Objects of the source that the copy doesn't have. */
  leftOut: LeftOutObject[];
  limits: string;
}

export const LIMITS =
  'This check looks for original values and familiar patterns. It can’t recognise personal data that nobody marked and that has no familiar shape. Treat copies as private.';

/** Adds up what was found, by place. */
export class Findings {
  readonly #found = new Map<string, Finding>();

  add(kind: FindingKind, place: string, message: string, count = 1): void {
    const key = JSON.stringify([kind, place, message]);
    const before = this.#found.get(key);
    if (before) before.count += count;
    else this.#found.set(key, { kind, place, message, count });
  }

  get list(): Finding[] {
    return [...this.#found.values()];
  }
}
