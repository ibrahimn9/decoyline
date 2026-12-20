import type { TextMask } from './catalog.ts';
import { MaskError } from './error.ts';
import {
  AMERICAN_AREAS,
  EXAMPLE_IBANS,
  FRENCH_FICTION,
  LISTS,
  NOWHERE,
  TEST_CARDS,
} from './lists.ts';
import type { Language, Lists } from './lists.ts';
import type { Digest } from './keys.ts';

/** Chosen for each source (FR-MSK-08, BR-33). */
export interface MaskSettings {
  language: Language;
  /** Two letters; null if unknown. Says how a phone number without a country code is read. */
  country: string | null;
}

export interface FakeContext {
  settings: MaskSettings;
  /** The most characters the column holds; Infinity if there is no limit. */
  room: number;
  /** Makes digests with the key of one kind of fake. */
  digest: (kind: string) => Digest;
}

/**
 * Turns one original into its fake. `about` says which person or place the row is about, if a
 * reviewer chose a column for that.
 */
export type TextFake = (original: string, about: string | null) => string;

const LETTERS = 'abcdefghjkmnpqrstvwxyz0123456789';
/** 5 bits for each character, up to 32. No `i`, `l`, `o` or `u`, so no words appear. */
export const code = (digest: Buffer, characters: number): string =>
  Array.from(digest.subarray(0, characters), (byte) => LETTERS[byte & 31]).join('');

const pick = <T>(list: readonly T[], digest: Buffer, at: number): T => {
  const found = list[digest.readUInt32BE(at) % list.length];
  if (found === undefined) throw new MaskError('a list of fakes is empty');
  return found;
};

/** Up to 60 decimal digits. */
const digitsOf = (digest: Buffer, count: number): string =>
  (BigInt(`0x${digest.toString('hex')}`) % 10n ** BigInt(count)).toString().padStart(count, '0');

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** More than enough: each attempt is equal by chance in one case of a thousand at most. */
const ATTEMPTS = 50;

/** Tries until the fake isn't the original itself (BR-38). */
export function notItself(original: string, make: (attempt: number) => string): string {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const fake = make(attempt);
    if (!sameText(fake, original)) return fake;
  }
  throw new MaskError('every fake was equal to its original');
}

/** Cuts whole characters, also those that take two places in a JavaScript string. */
export const cut = (text: string, room: number): string =>
  text.length <= room ? text : Array.from(text).slice(0, room).join('').trimEnd();

/** Writes other digits in the same layout: `06 12 34 56 78` becomes `06 39 98 92 23`. */
function likeOriginal(original: string, digits: string, layout: RegExp): string | null {
  // Anything else in the text, such as a name, must not come along.
  if (!layout.test(original)) return null;
  if (original.replace(/[^0-9A-Z]/gi, '').length !== digits.length) return null;
  let at = 0;
  return original.replace(/[0-9A-Z]/gi, () => digits[at++] ?? '');
}

const EMAIL_CODE = 16;
const DOMAIN = '@example.com';
const FEWEST_CODE = 8;
const TEXT_KEY = 26;

/** The fewest characters each kind needs; a shorter column needs another kind (FR-MSK-05). */
export function leastRoom(mask: TextMask): number {
  switch (mask.kind) {
    case 'email':
      return DOMAIN.length + FEWEST_CODE;
    case 'phone':
      return 10;
    case 'card':
      return mask.valid ? 14 : 13;
    case 'iban':
      return 15;
    case 'ip':
      return mask.version === 6 ? 39 : 15;
    case 'url':
      return 'https://example.com/'.length + FEWEST_CODE;
    case 'address':
      return mask.part === 'postcode' ? 5 : 1;
    case 'name':
    case 'company':
    case 'identifier':
    case 'free_text':
      return 1;
  }
}

/**
 * About how many different fakes a kind has. It decides whether a column that must not repeat can
 * have it (FR-MSK-03).
 */
export function variety(mask: TextMask, room: number): number {
  switch (mask.kind) {
    case 'email':
      return 32 ** Math.min(EMAIL_CODE, room - DOMAIN.length);
    case 'url':
      return 32 ** Math.min(EMAIL_CODE, room - 'https://example.com/'.length);
    case 'identifier':
      return 32 ** identifierCode(room).characters;
    case 'phone':
      return mask.format === 'undialable' ? 10 ** nowhereDigits(room) : 2_000;
    case 'name':
      return mask.part === 'full' ? 10_000 : 100;
    case 'address':
      return mask.part === 'full' ? 100_000 : mask.part === 'street' ? 10_000 : 10;
    case 'company':
      return 5_000;
    case 'card':
      return mask.valid ? 10 : 10 ** 9;
    case 'iban':
      return mask.valid ? 10 : 10 ** 10;
    case 'ip':
      return mask.version === 6 ? 2 ** 80 : 700;
    case 'free_text':
      return 1;
  }
}

export function textFake(mask: TextMask, context: FakeContext): TextFake {
  const fake = fakeOf(mask, context);
  return (original, about) => {
    const text = fake(original, about);
    if (text.length > context.room && Array.from(text).length > context.room) {
      throw new MaskError('a fake is too long for its column');
    }
    return text;
  };
}

function fakeOf(mask: TextMask, context: FakeContext): TextFake {
  const { settings, room } = context;
  const lists = LISTS[settings.language];
  switch (mask.kind) {
    case 'name': {
      const names = context.digest('name');
      return (original, about) =>
        notItself(original, (attempt) => {
          const { first, last } = person(lists, names, original, about, attempt);
          if (mask.part === 'first') return cut(first.text, room);
          if (mask.part === 'last') return cut(last.text, room);
          const full = `${first.text} ${last.text}`;
          return cut(full.length <= room ? full : `${first.text.slice(0, 1)}. ${last.text}`, room);
        });
    }
    case 'email':
      return emailFake(lists, context);
    case 'phone':
      return phoneFake(mask.format, context);
    case 'address': {
      const digest = context.digest('address');
      return (original, about) =>
        notItself(original, (attempt) => {
          const own = digest(`v:${original.trim()}`, attempt);
          const area = about === null ? own : digest(`p:${about}`, attempt);
          const [postcode, city] = pick(lists.places, area, 16);
          if (mask.part === 'postcode') return postcode;
          if (mask.part === 'city') return cut(city, room);
          const street = streetOf(lists, settings.language, own);
          if (mask.part === 'street') return cut(street, room);
          const full = `${street}, ${postcode} ${city}`;
          return cut(full.length <= room ? full : street, room);
        });
    }
    case 'company': {
      const digest = context.digest('company');
      return (original) =>
        notItself(original, (attempt) => {
          const own = digest(original.trim(), attempt);
          const words = `${pick(lists.nature, own, 0)} ${pick(lists.last, own, 4).text}`;
          const full = `${words} ${pick(lists.companyForms, own, 8)}`;
          return cut(full.length <= room ? full : words, room);
        });
    }
    case 'card': {
      const digest = context.digest('card');
      return (original) =>
        notItself(original, (attempt) => {
          const clean = original.replace(/\D/g, '');
          const own = digest(clean === '' ? original.trim() : clean, attempt);
          const number = mask.valid
            ? pick(
                TEST_CARDS.filter(({ length }) => length <= room),
                own,
                0,
              )
            : refusedCard(own, Math.min(room, cardLength(clean)));
          return likeOriginal(original, number, /^[\d -]+$/) ?? number;
        });
    }
    case 'iban': {
      const digest = context.digest('iban');
      return (original) =>
        notItself(original, (attempt) => {
          const clean = original.replace(/[\s-]/g, '').toUpperCase();
          const own = digest(clean, attempt);
          const account = mask.valid
            ? exampleIban(clean, own, room)
            : refusedIban(clean, own, room);
          return likeOriginal(original, account, /^[A-Z]{2}[\dA-Z -]+$/i) ?? account;
        });
    }
    case 'ip': {
      const digest = context.digest('ip');
      return (original) =>
        notItself(original, (attempt) => {
          const clean = original.trim().toLowerCase();
          const own = digest(clean, attempt);
          // Ranges for documentation: RFC 5737 and RFC 3849.
          if (mask.version === 6 || clean.includes(':')) {
            const groups = Array.from({ length: 6 }, (_, i) =>
              own.readUInt16BE(2 * i).toString(16),
            );
            return ['2001', 'db8', ...groups].join(':');
          }
          const network = pick(['192.0.2', '198.51.100', '203.0.113'], own, 0);
          return `${network}.${1 + (own.readUInt32BE(4) % 254)}`;
        });
    }
    case 'url': {
      const digest = context.digest('url');
      const base = 'https://example.com/';
      return (original) =>
        notItself(original, (attempt) => {
          const own = digest(original.trim(), attempt);
          return base + code(own, Math.min(EMAIL_CODE, room - base.length));
        });
    }
    case 'free_text': {
      const digest = context.digest('free_text');
      return (original) =>
        notItself(original, (attempt) =>
          neutralText(lists, digest(original.trim(), attempt), Math.min(room, lengthOf(original))),
        );
    }
    case 'identifier': {
      const digest = context.digest('identifier');
      const { prefix, characters } = identifierCode(room);
      // Not trimmed: with or without a space at the end, two keys are two keys.
      return (original) =>
        notItself(original, (attempt) => prefix + code(digest(original, attempt), characters));
    }
  }
}

const identifierCode = (room: number) =>
  room < 2 + FEWEST_CODE
    ? { prefix: '', characters: room }
    : { prefix: 'k_', characters: Math.min(TEXT_KEY, room - 2) };

/** The same choice for a name and an email, so that they agree (LLD 4 §3). */
function person(
  lists: Lists,
  digest: Digest,
  original: string,
  about: string | null,
  attempt: number,
) {
  const own = digest(about === null ? `v:${original.trim()}` : `p:${about}`, attempt);
  return { first: pick(lists.first, own, 0), last: pick(lists.last, own, 4) };
}

function emailFake(lists: Lists, { digest, room }: FakeContext): TextFake {
  const names = digest('name');
  const codes = digest('email');
  const characters = Math.min(EMAIL_CODE, room - DOMAIN.length);
  // An address has at most 64 characters before the @.
  const nameRoom = Math.min(64, room - DOMAIN.length) - characters - 1;
  return (original, about) => {
    const clean = original.trim().toLowerCase();
    return notItself(original, (attempt) => {
      const { first, last } = person(lists, names, clean, about, attempt);
      const name = `${first.latin}.${last.latin}`.slice(0, Math.max(0, nameRoom));
      const start = name.replace(/\.$/, '');
      return `${start === '' ? '' : `${start}.`}${code(codes(clean, attempt), characters)}${DOMAIN}`;
    });
  };
}

const nowhereDigits = (room: number) => Math.min(15, room - 1 - NOWHERE.length);
const PHONE_LAYOUT = /^[+\d\s().\-/]+$/;

/**
 * French and American numbers come from ranges reserved for fiction. Everything else gets a
 * country code that doesn't exist (BR-33).
 */
function phoneFake(
  format: 'FR' | 'US' | 'undialable' | null,
  { digest, settings, room }: FakeContext,
): TextFake {
  const digests = digest('phone');
  return (original) => {
    const text = original.trim();
    const all = text.replace(/\D/g, '');
    const zeros = /^\(?00/.test(text);
    const abroad = zeros || /^\(?\+/.test(text);
    const number = zeros ? all.slice(2) : all;
    const country = abroad
      ? number.startsWith('33')
        ? 'FR'
        : number.startsWith('1')
          ? 'US'
          : null
      : settings.country;
    // The same number, with or without its country code, gives the same fake.
    const national =
      country === 'FR'
        ? (abroad ? number.slice(2) : number).replace(/^0/, '')
        : country === 'US'
          ? number.replace(/^1(?=\d{10}$)/, '')
          : number;
    const clean = all === '' ? text : `${country ?? ''}:${national}`;

    return notItself(original, (attempt) => {
      const own = digests(clean, attempt);
      const chosen = format ?? country;
      if (chosen === 'FR') {
        const root = /^[67]/.test(national)
          ? FRENCH_FICTION.mobile
          : pick(FRENCH_FICTION.fixed, own, 8);
        const fake = root + digitsOf(own.subarray(0, 8), 4);
        const digits = abroad ? `${zeros ? '00' : ''}33${fake.slice(1)}` : fake;
        return likeOriginal(text, digits, PHONE_LAYOUT) ?? (abroad ? `+33${fake.slice(1)}` : fake);
      }
      if (chosen === 'US') {
        const area = pick(AMERICAN_AREAS, own, 8);
        const fake = `${area}55501${digitsOf(own.subarray(0, 8), 2)}`;
        const digits = number.length === 11 || abroad ? `${zeros ? '00' : ''}1${fake}` : fake;
        return likeOriginal(text, digits, PHONE_LAYOUT) ?? (abroad ? `+1${fake}` : fake);
      }
      return `+${NOWHERE}${digitsOf(own, nowhereDigits(room))}`;
    });
  };
}

function streetOf(lists: Lists, language: Language, digest: Buffer): string {
  const number = 1 + (digest.readUInt32BE(0) % 199);
  const kind = pick(lists.streetKinds, digest, 4);
  const word = pick(lists.nature, digest, 8);
  if (language === 'fr') return lists.street(number, `${kind} des ${word}`);
  return lists.street(number, language === 'ar' ? `${kind} ${word}` : `${word} ${kind}`);
}

const FICTION = new RegExp(
  `^(?:(?:0|33)(?:${[...FRENCH_FICTION.fixed, FRENCH_FICTION.mobile].map((root) => root.slice(1)).join('|')})|1?\\d{3}55501|${NOWHERE})`,
);
const DOCUMENTATION = /^(?:192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|2001:0?db8:)/;

/**
 * An original that belongs to nobody and that our own fakes can equal: a test card, the example
 * account of a bank, a number for films. The leak check would find it everywhere.
 */
export function isReserved(kind: string, original: string): boolean {
  const clean = original.replace(/[^\dA-Z]/gi, '').toUpperCase();
  switch (kind) {
    case 'card':
      return TEST_CARDS.includes(clean);
    case 'iban':
      return EXAMPLE_IBANS.includes(clean);
    case 'ip':
      return DOCUMENTATION.test(original.trim().toLowerCase());
    case 'phone':
      return FICTION.test(clean.replace(/^00/, ''));
    default:
      return false;
  }
}

const cardLength = (digits: string) =>
  digits.length >= 13 && digits.length <= 19 ? digits.length : 16;

/** A number from a test range whose last digit is wrong, so every check refuses it. */
function refusedCard(digest: Buffer, length: number): string {
  const start = `400000${digitsOf(digest.subarray(0, 16), length - 7)}`;
  const right = luhnDigit(start);
  return start + String((right + 1 + (digest.readUInt32BE(16) % 9)) % 10);
}

/** The digit that makes the number pass Luhn's check. */
function luhnDigit(start: string): number {
  let sum = 0;
  for (let i = 0; i < start.length; i += 1) {
    const digit = Number(start[start.length - 1 - i]);
    const doubled = i % 2 === 0 ? digit * 2 : digit;
    sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return (10 - (sum % 10)) % 10;
}

const IBAN = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;
const IBAN_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** The same country, length and layout, with check digits that are wrong. */
function refusedIban(clean: string, digest: Buffer, room: number): string {
  const model = IBAN.test(clean)
    ? clean
    : room >= 27
      ? `FR00${'0'.repeat(23)}`
      : `NO00${'0'.repeat(11)}`;
  const account = Array.from(model.slice(4), (character, i) => {
    const byte = digest[i] ?? 0;
    return /\d/.test(character) ? String(byte % 10) : IBAN_LETTERS[byte % 26];
  }).join('');
  const country = model.slice(0, 2);
  const right = 98 - remainder97(`${account}${country}00`);
  // 01 to 97, and never the right one.
  const wrong = 1 + ((right + (digest.readUInt16BE(30) % 96)) % 97);
  return `${country}${String(wrong).padStart(2, '0')}${account}`;
}

function remainder97(text: string): number {
  let remainder = 0;
  for (const character of text) {
    for (const digit of String(parseInt(character, 36))) {
      remainder = (remainder * 10 + Number(digit)) % 97;
    }
  }
  return remainder;
}

function exampleIban(clean: string, digest: Buffer, room: number): string {
  const short = EXAMPLE_IBANS.filter(({ length }) => length <= room);
  const home = short.filter((iban) => iban.startsWith(clean.slice(0, 2)) && iban !== clean);
  return pick(home.length > 0 ? home : short, digest, 0);
}

/** As PostgreSQL counts: an emoji is one character, and two places in a JavaScript string. */
const lengthOf = (text: string): number =>
  /[\uD800-\uDFFF]/.test(text) ? Array.from(text).length : text.length;

/** Sentences of exactly this length, so that a check on the length still holds. */
function neutralText(lists: Lists, digest: Buffer, length: number): string {
  const all = lists.sentences;
  let at = digest.readUInt32BE(0);
  // None shares a factor with the 20 sentences, so each is used before one comes back.
  const step = pick([1, 3, 7, 9, 11], digest, 4);
  const parts: string[] = [];
  for (let size = 0; size <= length; at += step) {
    const sentence = all[at % all.length] ?? '';
    parts.push(sentence);
    size += sentence.length + 1;
  }
  return parts.join(' ').slice(0, length).replace(/ $/, '.');
}
