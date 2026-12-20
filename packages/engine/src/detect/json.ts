import type { Suggestion } from './column.ts';
import { KIND_WORDS } from './kinds.ts';
import type { Kind } from './kinds.ts';
import { isCard, isEmail, isFullName, isIban, isIp, isPhone, isSecret, isUuid } from './values.ts';

/** LLD 4 §4: more different keys than this means the keys are data. */
export const MOST_KEYS = 200;
export const DEEPEST = 20;

const TESTS: readonly (readonly [Kind, (value: string) => boolean])[] = [
  ['email', isEmail],
  ['iban', isIban],
  ['card', isCard],
  ['ip', isIp],
  ['phone', isPhone],
  ['secret', isSecret],
  ['name', isFullName],
];

/** What one text inside JSON looks like, or null. */
export const kindOfText = (text: string): Kind | null =>
  TESTS.find(([, test]) => test(text))?.[0] ?? null;

/** Of the values at one path, this share must look like a kind of data. */
export const PATH_SHARE = 0.2;

interface Path {
  seen: number;
  matches: Map<Kind, number>;
}

/**
 * Looks at each path of the sampled documents. The reason only counts them: a key can be personal
 * itself, such as an email address used as a key. `pathsToReview` lists those that are common.
 */
export function detectJson(values: readonly string[]): Suggestion {
  const paths = new Map<string, Path>();
  const keys = new Set<string>();
  let unreadable = 0;
  for (const value of values) {
    try {
      walk(JSON.parse(value), '$', 0, paths, keys);
    } catch {
      unreadable += 1;
    }
  }

  if (keys.size > MOST_KEYS || [...keys].some(looksLikeData)) {
    return {
      kind: 'opaque',
      confidence: 80,
      reason: 'JSON whose keys look like data themselves',
    };
  }
  const personal = new Set<Kind>();
  let count = 0;
  for (const { seen, matches } of paths.values()) {
    const found = [...matches].filter(([, n]) => n / seen >= PATH_SHARE).map(([kind]) => kind);
    if (found.length > 0) count += 1;
    for (const kind of found) personal.add(kind);
  }
  const kinds = [...personal].map((kind) => KIND_WORDS[kind]).sort();
  const parts = [
    `JSON with ${paths.size} ${paths.size === 1 ? 'path' : 'paths'}`,
    ...(count > 0 ? [`${count} with ${kinds.join(', ')}`] : []),
    ...(unreadable > 0 ? [`${unreadable} values were cut or unreadable`] : []),
  ];
  return { kind: 'json', confidence: 80, reason: parts.join('; ') };
}

export const looksLikeData = (key: string): boolean =>
  isEmail(key) ||
  isPhone(key) ||
  isIban(key) ||
  isCard(key) ||
  isUuid(key) ||
  isIp(key) ||
  /^\d{4,}$/.test(key);

function walk(
  value: unknown,
  path: string,
  depth: number,
  paths: Map<string, Path>,
  keys: Set<string>,
): void {
  if (depth > DEEPEST) return;
  if (Array.isArray(value)) {
    for (const item of value) walk(item, `${path}[*]`, depth + 1, paths, keys);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      keys.add(key);
      walk(item, `${path}.${key}`, depth + 1, paths, keys);
    }
  } else if (value !== null) {
    const entry = paths.get(path) ?? { seen: 0, matches: new Map<Kind, number>() };
    paths.set(path, entry);
    entry.seen += 1;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    const kind = kindOfText(text);
    if (kind) entry.matches.set(kind, (entry.matches.get(kind) ?? 0) + 1);
  }
}
