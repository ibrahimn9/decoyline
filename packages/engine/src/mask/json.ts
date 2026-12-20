import type { PathRule } from './catalog.ts';
import { writePath } from './path.ts';
import type { JsonPath } from './path.ts';
import { DEEPEST, kindOfText, looksLikeData, MOST_KEYS, PATH_SHARE } from '../detect/index.ts';
import type { Kind } from '../detect/index.ts';
import { reveal } from '../original.ts';
import type { Original } from '../original.ts';

/** Longer values are left out (LLD 4 §4). */
export const LONGEST_JSON = 1_000_000;

/** A key is common if this share of the objects at its place has it, and at least so many do. */
const COMMON_SHARE = 0.2;
const COMMON_LEAST = 3;

/** A number keeps the digits it was written with, however many. */
class JsonNumber {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

type Json = string | boolean | null | JsonNumber | Json[] | { [key: string]: Json };

/** Null if the text isn't JSON. The error of JSON.parse quotes the text, so it stops here. */
function parse(text: string): Json | undefined {
  try {
    return JSON.parse(text, (_, value: unknown, context?: { source?: string }) =>
      typeof value === 'number' ? new JsonNumber(context?.source ?? String(value)) : value,
    ) as Json;
  } catch {
    return undefined;
  }
}

/**
 * Finds the keys that most likely name a field, by counting how many objects at the same place have
 * them. A key that is data itself, such as a name in `{"Nadia": 3}`, is rare at its place. Looks at
 * a sample; keys that aren't in the answer are left out of every value (ADR-021).
 */
export function commonKeys(values: Iterable<string>): ReadonlySet<string> {
  const objects = new Map<string, number>();
  const seen = new Map<string, { parent: string; count: number }>();
  const visit = (value: Json, path: JsonPath): void => {
    if (path.length > DEEPEST) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, [...path, null]);
    } else if (typeof value === 'object' && value !== null && !(value instanceof JsonNumber)) {
      const parent = writePath(path);
      objects.set(parent, (objects.get(parent) ?? 0) + 1);
      for (const [key, item] of Object.entries(value)) {
        if (looksLikeData(key)) continue;
        const name = writePath([...path, key]);
        const entry = seen.get(name) ?? { parent, count: 0 };
        seen.set(name, entry);
        entry.count += 1;
        visit(item, [...path, key]);
      }
    }
  };
  for (const text of values) {
    const value = text.length > LONGEST_JSON ? undefined : parse(text);
    if (value !== undefined) visit(value, []);
  }
  return new Set(
    [...seen]
      .filter(
        ([, { parent, count }]) =>
          count >= COMMON_LEAST && count >= COMMON_SHARE * (objects.get(parent) ?? 0),
      )
      .map(([name]) => name),
  );
}

/** A place in JSON that a person can decide about (FR-COL-08). Never a value. */
export interface PathToReview {
  path: string;
  /** What its values look like; null if nothing was recognised. */
  kind: Kind | null;
}

/** The paths of plain values that are reached through common keys only, in a fixed order. */
export function pathsToReview(values: readonly Original[]): PathToReview[] {
  const texts = values.map(reveal);
  const common = commonKeys(texts);
  const paths = new Map<string, { seen: number; kinds: Map<Kind, number> }>();
  const visit = (value: Json, path: JsonPath): void => {
    if (value === null || path.length > DEEPEST) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, [...path, null]);
    } else if (typeof value === 'object' && !(value instanceof JsonNumber)) {
      for (const [key, item] of Object.entries(value)) {
        const below = [...path, key];
        // A rare key may be data, so nothing below it is listed either.
        if (common.has(writePath(below))) visit(item, below);
      }
    } else {
      const name = writePath(path);
      const entry = paths.get(name) ?? { seen: 0, kinds: new Map<Kind, number>() };
      paths.set(name, entry);
      entry.seen += 1;
      const kind = kindOfText(value instanceof JsonNumber ? value.text : String(value));
      if (kind) entry.kinds.set(kind, (entry.kinds.get(kind) ?? 0) + 1);
    }
  };
  for (const text of texts) {
    const value = parse(text);
    if (value !== undefined) visit(value, []);
  }
  return [...paths]
    .map(([path, { seen, kinds }]) => {
      const [most] = [...kinds].sort((a, b) => b[1] - a[1]);
      return { path, kind: most && most[1] / seen >= PATH_SHARE ? most[0] : null };
    })
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** What was left out of JSON values, for the report. Counts only. */
export interface JsonLosses {
  /** Whole values: not JSON, too long, too deep, or with keys that look like data. */
  values: number;
  /** Keys that were neither common nor reviewed, with everything below them. */
  keys: number;
}

export interface JsonMasks {
  text: (original: string) => string;
  amount: (original: string) => string;
  /** The fake of one value at a reviewed path. */
  at: (path: string, original: string, isNumber: boolean) => { text: string; isNumber: boolean };
}

/** Thrown inside one value only: that value is left out. */
class LeftOut extends Error {}

/**
 * Masks JSON (LLD 4 §4, BR-36). Reviewed paths follow their rule. Elsewhere text becomes neutral
 * text, numbers are scaled, and true, false and null stay. Answers null for a value to leave out.
 */
export function jsonFake(
  rules: ReadonlyMap<string, PathRule>,
  common: ReadonlySet<string>,
  masks: JsonMasks,
  losses: JsonLosses,
): (original: string) => string | null {
  const reviewed = new Set([...rules.keys()].flatMap(withParents));

  const scalar = (
    value: string | boolean | JsonNumber,
    rule: PathRule | undefined,
    path: string,
  ) => {
    if (typeof value === 'boolean') return String(value);
    const isNumber = value instanceof JsonNumber;
    const original = isNumber ? value.text : value;
    if (rule?.do === 'keep') return isNumber ? original : JSON.stringify(original);
    if (rule?.do === 'mask') {
      const fake = original === '' ? { text: '', isNumber } : masks.at(path, original, isNumber);
      return fake.isNumber ? fake.text : JSON.stringify(fake.text);
    }
    return isNumber ? masks.amount(original) : JSON.stringify(masks.text(original));
  };

  const write = (value: Json, path: JsonPath): string | undefined => {
    if (path.length > DEEPEST) throw new LeftOut();
    const name = writePath(path);
    const rule = rules.get(name);
    if (rule?.do === 'remove') return undefined;
    if (value === null) return 'null';
    if (Array.isArray(value)) {
      const items = value.map((item) => write(item, [...path, null]));
      return `[${items.filter((item) => item !== undefined).join(',')}]`;
    }
    if (typeof value !== 'object' || value instanceof JsonNumber) return scalar(value, rule, name);

    const entries = Object.entries(value);
    if (entries.length > MOST_KEYS) throw new LeftOut();
    const fields: string[] = [];
    for (const [key, item] of entries) {
      const below = [...path, key];
      const place = writePath(below);
      if (!reviewed.has(place)) {
        if (looksLikeData(key)) throw new LeftOut();
        if (!common.has(place)) {
          losses.keys += 1;
          continue;
        }
      }
      const text = write(item, below);
      if (text !== undefined) fields.push(`${JSON.stringify(key)}:${text}`);
    }
    return `{${fields.join(',')}}`;
  };

  return (original) => {
    const value = original.length > LONGEST_JSON ? undefined : parse(original);
    try {
      if (value !== undefined) return write(value, []) ?? null;
    } catch (error) {
      if (!(error instanceof LeftOut)) throw error;
    }
    losses.values += 1;
    return null;
  };
}

/** `$.a[*].b` is reached through `$.a`, whose key must stay too. */
function withParents(path: string): string[] {
  const steps = path.match(/^\$|\.[\w-]+|\[\*\]|\["(?:[^"\\]|\\.)*"\]/g) ?? [];
  return steps.map((_, i) => steps.slice(0, i + 1).join(''));
}
