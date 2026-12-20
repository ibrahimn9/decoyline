import { reveal } from '../original.ts';
import type { Original } from '../original.ts';
import type { ColumnType, Family } from '../types.ts';
import { detectJson } from './json.ts';
import { KIND_WORDS } from './kinds.ts';
import type { Kind } from './kinds.ts';
import {
  isCard,
  isCompany,
  isEmail,
  isFullName,
  isIban,
  isIp,
  isOneName,
  isPhone,
  isSecret,
  isStreet,
  isUrl,
  isUuid,
  LONGEST_VALUE,
  mayBeName,
  words,
  writtenDate,
} from './values.ts';
import {
  ABOUT_WORDS,
  BARE_NAMES,
  COLUMN_WORDS,
  list,
  PEOPLE_TABLES,
  SENSITIVE_WORDS,
} from './words.ts';

export interface ColumnToJudge {
  table: string;
  column: string;
  type: Omit<ColumnType, 'base' | 'modifier'>;
  /** Part of a primary key, or of a link's columns on either side. */
  inKey: boolean;
  /** Up to 1,000 values that aren't NULL; the elements of arrays and the ends of ranges. */
  values: readonly Original[];
  /** `YYYY-MM-DD`. Given from outside, because detection has no clock. */
  today: string;
}

export interface Suggestion {
  /** Null: nothing to suggest, a person has to look. */
  kind: Kind | null;
  /** 0 to 100. From 70, a suggestion can be accepted for a whole group (LLD 2 §4). */
  confidence: number;
  /** Words and counts, never a value. */
  reason: string;
}

const NAME_POINTS = 40;
const TABLE_POINTS = 10;
const MOST_MATCH_POINTS = 60;
const SOME_MATCH_POINTS = 30;
/** The type leaves no doubt, or PostgreSQL itself says the column is a key. */
const FACT = 90;
/** Under this, we say "Can't tell". */
export const WORTH_SHOWING = 40;
const ENOUGH_VALUES = 50;

// Names ------------------------------------------------------------------------------

/** `customerEmail2` → `customer email`. */
export function spokenName(name: string): string {
  const separated = name
    .replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2');
  return words(separated)
    .map((word) => word.replace(/\d+$/, ''))
    .filter((word) => word !== '')
    .join(' ');
}

/** German writes ä, ö and ü as ae, oe and ue where it can't use them: `staatsangehoerigkeit`. */
const withoutUmlauts = (text: string) => text.replace(/([aou])e/g, '$1');
const hasPhrase = (spoken: string, phrase: string) =>
  ` ${spoken} `.includes(` ${phrase} `) ||
  ` ${withoutUmlauts(spoken)} `.includes(` ${withoutUmlauts(phrase)} `);

const PHRASES = COLUMN_WORDS.flatMap(
  ([kind, text]) => list(text).map((phrase) => ({ kind, phrase })),
  // The longest phrase wins: `adresse ip` is an IP address, `adresse` a postal one.
).sort((a, b) => b.phrase.length - a.phrase.length);
const ABOUT = list(ABOUT_WORDS);
const SENSITIVE = list(SENSITIVE_WORDS);
const BARE = list(BARE_NAMES);
const PEOPLE = new Set(list(PEOPLE_TABLES));

const isAboutPeople = (table: string) =>
  spokenName(table)
    .split(' ')
    .some((word) => PEOPLE.has(word));

function kindFromName(table: string, column: string): Kind | null {
  const spoken = spokenName(column);
  if (BARE.includes(spoken)) return isAboutPeople(table) ? 'name' : null;
  const found = PHRASES.find(({ phrase }) => hasPhrase(spoken, phrase));
  if (!found) return null;
  // `born_at` is still a date of birth.
  if (found.kind === 'date_of_birth') return found.kind;
  const rest = ` ${spoken} `.replace(` ${found.phrase} `, ' ');
  if (ABOUT.some((word) => hasPhrase(rest.trim(), word))) return null;
  return found.kind;
}

// Values -----------------------------------------------------------------------------

type Test = (value: string) => boolean;

/** Which kinds each type can hold. A date can't be an email, whatever the column is called. */
const TEXT_TESTS: readonly (readonly [Kind, Test])[] = [
  ['email', isEmail],
  ['iban', isIban],
  ['card', isCard],
  ['url', isUrl],
  ['ip', isIp],
  ['phone', isPhone],
  ['secret', isSecret],
  ['address', isStreet],
  ['company', isCompany],
  ['name', isFullName],
];

/** Tests that a label hardly ever passes by chance. */
const UNMISTAKABLE = TEXT_TESTS.filter(([kind]) =>
  ['email', 'iban', 'card', 'phone', 'ip'].includes(kind),
);

/** Weaker tests, used only when the column's name already says the same. */
const CONFIRMING: Partial<Record<Kind, Test>> = {
  name: isOneName,
  phone: (value) => /^\d{8,15}$/.test(value.replace(/[\s().+-]/g, '')),
  address: (value) => /[\p{L}\d]/u.test(value) && value.length <= 200,
  company: (value) => /\p{L}/u.test(value) && value.length <= 120,
  identifier: (value) => /\d/.test(value) && value.length <= 40,
  secret: (value) => !/\s/.test(value) && value.length >= 4,
  card: (value) => /^[\d *xX-]{8,23}$/.test(value),
  iban: (value) => /^[A-Za-z0-9 -]{8,42}$/.test(value),
  free_text: (value) => /\s/.test(value.trim()),
};

function pointsFor(share: number): number {
  if (share >= 0.8) return MOST_MATCH_POINTS;
  return share >= 0.2 ? SOME_MATCH_POINTS : 0;
}

const matchReason = (matching: number, total: number, kind: Kind) =>
  `${matching} of ${total} values look like ${KIND_WORDS[kind]}`;

/** Suggests what a column holds (FR-COL-01, LLD 2 §4). It never decides. */
export function suggest(column: ColumnToJudge): Suggestion {
  const { type } = column;
  if (type.problem !== null) return { kind: null, confidence: 0, reason: type.problem };

  const values = column.values.map((value) => reveal(value).slice(0, LONGEST_VALUE));
  const spoken = spokenName(column.column);
  const sensitive = SENSITIVE.some((phrase) => hasPhrase(spoken, phrase));
  if (sensitive && type.family !== 'json') {
    return { kind: null, confidence: 0, reason: 'The name suggests sensitive data: please decide' };
  }

  const best = strongest(column, values);
  // A key stays a key, unless it clearly is something else: some tables use the email as key.
  if (column.inKey && best.confidence < 70 && KEY_FAMILIES.has(type.family) && !type.array) {
    return { kind: 'identifier', confidence: FACT, reason: 'Identifies a row or points at one' };
  }
  if (best.confidence >= WORTH_SHOWING) return best;
  // Not enough for a suggestion, but the person deciding should know.
  if (best.confidence > 0) return { kind: null, confidence: 0, reason: best.reason };
  return plain(column, values) ?? unsure(values.length);
}

const KEY_FAMILIES = new Set(['integer', 'uuid', 'text']);

function strongest(column: ColumnToJudge, values: readonly string[]): Suggestion {
  const named = kindFromName(column.table, column.column);
  switch (column.type.family) {
    case 'text':
      return judgeText(column, named, values);
    case 'integer':
    case 'number':
      return judgeNumber(column, named, values);
    case 'date':
      return judgeDate(column, named, values);
    case 'json':
      return detectJson(values);
    case 'uuid':
      return fact('identifier', 'The type is an identifier');
    case 'network':
      return fact(
        values.some((value) => MAC.test(value)) ? 'identifier' : 'ip',
        'The type is a network address',
      );
    case 'binary':
      return fact('opaque', 'Binary data can’t be checked or replaced');
    case 'geometry':
      return fact('opaque', 'A position can point at someone’s home');
    case 'document':
      return fact('opaque', 'The type holds words or values taken from other data');
    case 'boolean':
    case 'time':
    case 'enum':
    case 'other':
      return unsure(values.length);
  }
}

const MAC = /^(?:[0-9a-f]{2}:){5,7}[0-9a-f]{2}$/i;

const fact = (kind: Kind, reason: string): Suggestion => ({ kind, confidence: FACT, reason });

const unsure = (count: number): Suggestion => ({
  kind: null,
  confidence: 0,
  reason: count === 0 ? 'No values to look at' : 'Nothing recognised',
});

function score(
  column: ColumnToJudge,
  kind: Kind,
  named: boolean,
  matching: number,
  total: number,
): Suggestion {
  const tablePoints = named && kind !== 'secret' && isAboutPeople(column.table) ? TABLE_POINTS : 0;
  const valuePoints = total === 0 ? 0 : pointsFor(matching / total);
  const reasons = [
    ...(named ? [`The name suggests ${KIND_WORDS[kind]}`] : []),
    ...(valuePoints > 0 ? [matchReason(matching, total, kind)] : []),
    ...(named && total === 0 ? ['no values to look at'] : []),
    ...(named && total > 0 && valuePoints === 0 ? ['its values don’t confirm it'] : []),
  ];
  return {
    kind,
    confidence: Math.min(100, (named ? NAME_POINTS : 0) + tablePoints + valuePoints),
    reason: reasons.join('; '),
  };
}

const count = (values: readonly string[], test: Test) =>
  values.reduce((n, value) => (test(value) ? n + 1 : n), 0);

function judgeText(
  column: ColumnToJudge,
  named: Kind | null,
  values: readonly string[],
): Suggestion {
  const dates = values.map(writtenDate).filter((date) => date !== null);
  if (dates.length > 0 && dates.length >= values.length * 0.8) {
    return judgeDate(column, named, dates);
  }
  const found: Suggestion[] = [];
  for (const [kind, test] of TEXT_TESTS) {
    let matching = count(values, test);
    // A few names repeated many times are more likely labels, such as "Grand Hotel".
    if (kind === 'name' && named !== 'name' && distinctShare(values) < 0.5) matching = 0;
    const confirming = named === kind ? CONFIRMING[kind] : undefined;
    if (confirming) matching = Math.max(matching, count(values, confirming));
    if (matching > 0 || named === kind) {
      found.push(score(column, kind, named === kind, matching, values.length));
    }
  }
  if (named !== null && !found.some(({ kind }) => kind === named)) {
    const confirming = CONFIRMING[named];
    const matching = confirming ? count(values, confirming) : 0;
    found.push(score(column, named, true, matching, values.length));
  }
  const prose = values.length > 0 && isProse(values);
  if (prose) {
    const reason = 'Long, varied text that people seem to have written';
    found.push({ kind: 'free_text', confidence: named === 'free_text' ? 100 : 70, reason });
  }
  if (values.length > 0 && count(values, isUuid) / values.length >= 0.8) {
    found.push(fact('identifier', matchReason(count(values, isUuid), values.length, 'identifier')));
  }
  return found.reduce(
    (best, next) => (next.confidence > best.confidence ? next : best),
    unsure(values.length),
  );
}

function distinctShare(values: readonly string[]): number {
  return values.length === 0 ? 0 : new Set(values).size / values.length;
}

function isProse(values: readonly string[]): boolean {
  const average = values.reduce((sum, value) => sum + value.length, 0) / values.length;
  const spaced = count(values, (value) => value.trim().split(/\s+/, 5).length >= 4) / values.length;
  return average > 40 && spaced >= 0.5 && distinctShare(values) >= 0.5;
}

function judgeNumber(
  column: ColumnToJudge,
  named: Kind | null,
  values: readonly string[],
): Suggestion {
  if (named === null || named === 'date_of_birth') return judgeBirthYear(column, named, values);
  if (
    named !== 'phone' &&
    named !== 'card' &&
    named !== 'iban' &&
    named !== 'identifier' &&
    named !== 'secret'
  ) {
    return unsure(values.length);
  }
  const test = CONFIRMING[named] ?? (() => false);
  return score(column, named, true, count(values, test), values.length);
}

function judgeBirthYear(
  column: ColumnToJudge,
  named: Kind | null,
  values: readonly string[],
): Suggestion {
  const years = values.filter((value) => /^(?:19|20)\d\d$/.test(value));
  if (named === null && years.length < values.length * 0.8) return unsure(values.length);
  return judgeDate(
    column,
    named,
    years.map((year) => `${year}-01-01`),
  );
}

function judgeDate(
  column: ColumnToJudge,
  named: Kind | null,
  values: readonly string[],
): Suggestion {
  const years = values.map((value) => Number(/^(\d{4})-\d\d-\d\d/.exec(value)?.[1] ?? 0));
  const thisYear = Number(column.today.slice(0, 4));
  const isNamed = named === 'date_of_birth';
  const possible = values.filter(
    (value, i) => (years[i] ?? 0) >= 1900 && value.slice(0, 10) <= column.today,
  );
  // Without a telling name, dates must look like those of a population: many years, mostly old.
  const grown = years.filter((year) => year > 0 && year <= thisYear - 15).length;
  const population = new Set(years).size >= 20 && grown >= values.length / 2;
  const matching = isNamed || population ? possible.length : 0;
  if (!isNamed && matching === 0) return unsure(values.length);
  return score(column, 'date_of_birth', isNamed, matching, values.length);
}

/** Suggests Keep only for data with nothing personal in its name, its type or its values. */
function plain(column: ColumnToJudge, values: readonly string[]): Suggestion | null {
  const named = kindFromName(column.table, column.column);
  if (named !== null) return null;
  const keep = (reason: string): Suggestion => ({ kind: 'plain', confidence: 70, reason });
  const harmless = HARMLESS[column.type.family];
  if (harmless !== undefined) return keep(harmless);
  if (column.type.family !== 'text' || values.length < ENOUGH_VALUES) return null;
  // A short list of capitalised words can be a list of people.
  if (count(values, mayBeName) / values.length >= 0.2) return null;
  // One address or number among the labels is enough for doubt.
  for (const [kind, test] of UNMISTAKABLE) {
    const matching = count(values, test);
    if (matching > 0) {
      return { kind: null, confidence: 0, reason: matchReason(matching, values.length, kind) };
    }
  }
  const distinct = new Set(values).size;
  return distinct <= 20 && distinct / values.length <= 0.1
    ? keep(`Only ${distinct} different values in ${values.length}`)
    : null;
}

const HARMLESS: Partial<Record<Family, string>> = {
  boolean: 'Only true or false',
  enum: 'A fixed list of values',
  integer: 'Numbers, with nothing personal in the name',
  number: 'Numbers, with nothing personal in the name',
  date: 'Dates or times, with nothing personal in the name',
  time: 'Dates or times, with nothing personal in the name',
};
