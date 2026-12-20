/** Words without the punctuation around them, in lower case. `O'Neil` and `j.doe@x.io` stay whole. */
export const wordsOf = (text: string): string[] =>
  text
    .normalize('NFC')
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter((word) => word !== '');

/** Each run of so many neighbouring words. */
export function* runsOf(words: readonly string[], size: number): Generator<string> {
  for (let i = 0; i + size <= words.length; i += 1) yield words.slice(i, i + size).join(' ');
}

const PARTICLE = 4;

/**
 * The ways a name is also written: `Canary Jane`, and `Jane Canary` for `Jane M. Canary`. Not the
 * pairs of short words, such as `de la`: they are in every text.
 */
export function pairsToKeep(words: readonly string[]): string[] {
  const [first = '', last = ''] = [words[0], words.at(-1)];
  const isLong = (word: string) => word.length >= PARTICLE;
  const pairs: string[] = [];
  if (words.length === 2) pairs.push(`${last} ${first}`);
  if (words.length > 2) {
    if (isLong(first) && isLong(last)) pairs.push(`${first} ${last}`, `${last} ${first}`);
    for (let i = 0; i + 1 < words.length; i += 1) {
      const [a = '', b = ''] = [words[i], words[i + 1]];
      if (isLong(a) && isLong(b)) pairs.push(`${a} ${b}`);
    }
  }
  return pairs;
}

export const compact = (text: string): string => text.replace(/[\s-]/g, '').toLowerCase();

const FEWEST_DIGITS = 7;

/** Digits only, with and without the country code of the two countries whose rules we know. */
export function phoneForms(text: string): string[] {
  const digits = text.replace(/\D/g, '');
  const bare = /^\D*00/.test(text) ? digits.slice(2) : digits;
  if (bare.length < FEWEST_DIGITS) return [];
  const forms = new Set([bare]);
  const abroad = bare !== digits || text.trimStart().startsWith('+');
  if (abroad && /^33\d{9}$/.test(bare)) forms.add(`0${bare.slice(2)}`);
  if (!abroad && /^0[1-9]\d{8}$/.test(bare)) forms.add(`33${bare.slice(1)}`);
  if (/^1\d{10}$/.test(bare)) forms.add(bare.slice(1));
  if (!abroad && /^[2-9]\d{9}$/.test(bare)) forms.add(`1${bare}`);
  return [...forms];
}

/** `0033…` is the same number as `+33…`. */
const withoutZeros = (digits: string) => (digits.startsWith('00') ? digits.slice(2) : digits);

const DIGITS = /\d(?:[\s().\-/]{0,3}\d){6,40}/g;

/**
 * Every number in a text that is long enough for a phone or a card, without what separates its
 * digits. `2024-01-02 06 12 34 56 78` is one such run, so its pieces are tried as well.
 */
export function* digitRuns(text: string): Generator<string> {
  for (const [found] of text.matchAll(DIGITS)) {
    const groups = found.split(/\D+/);
    const whole = groups.join('');
    yield withoutZeros(whole);
    if (groups.length === 1) continue;
    for (let from = 0; from < groups.length; from += 1) {
      let piece = '';
      for (let to = from; to < groups.length && piece.length <= 19; to += 1) {
        piece += groups[to] ?? '';
        if (piece.length >= FEWEST_DIGITS && piece.length <= 19) yield withoutZeros(piece);
      }
    }
  }
}
