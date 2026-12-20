import { list, STREETS } from './words.ts';

// Every pattern here reads text written by strangers, so it must take linear time: no repeated
// group whose parts can match the same characters in two ways. values.test.ts tries long inputs.

/** Longer values are cut first. Nothing recognisable is longer, except free text. */
export const LONGEST_VALUE = 10_000;

const digitsOf = (text: string) => text.replace(/\D/g, '');

const EMAIL = /^[^\s@,;<>()"]{1,64}@[^\s@.,;<>()"]{1,63}(?:\.[^\s@.,;<>()"]{1,63}){1,8}$/;
export const isEmail = (text: string): boolean => EMAIL.test(text.trim());

const DATE_LIKE = /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|^\d{1,2}[-/.]\d{1,2}[-/.]\d{4}$/;
const PHONE_CHARACTERS = /^\+?[\d\s().\-/]{6,30}$/;

/** 8 to 15 digits, written the way phone numbers are: `+33…`, `06…`, `555-123-4567`. */
export function isPhone(value: string): boolean {
  const text = value.trim();
  if (!PHONE_CHARACTERS.test(text) || DATE_LIKE.test(text) || /^\d*\.\d+$/.test(text)) return false;
  const digits = digitsOf(text);
  if (digits.length < 8 || digits.length > 15) return false;
  return (
    /^(\+|00)[1-9]/.test(text) ||
    /^[6-9]\d{2}[ .-]\d{3}[ .-]\d{3}$/.test(text) ||
    /^\(?0[1-9]/.test(text) ||
    /^\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}$/.test(text)
  );
}

/** Luhn's checksum: one random number in ten passes it too. */
export function isCard(value: string): boolean {
  const text = value.trim();
  if (!/^[\d -]{13,23}$/.test(text)) return false;
  const digits = digitsOf(text);
  if (digits.length < 13 || digits.length > 19 || /^0+$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    const digit = Number(digits[digits.length - 1 - i]);
    const doubled = i % 2 === 1 ? digit * 2 : digit;
    sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return sum % 10 === 0;
}

const IBAN_LENGTHS: Readonly<Record<string, number>> = {
  AD: 24,
  AE: 23,
  AT: 20,
  BE: 16,
  BG: 22,
  CH: 21,
  CY: 28,
  CZ: 24,
  DE: 22,
  DK: 18,
  EE: 20,
  ES: 24,
  FI: 18,
  FR: 27,
  GB: 22,
  GI: 23,
  GR: 27,
  HR: 21,
  HU: 28,
  IE: 22,
  IL: 23,
  IS: 26,
  IT: 27,
  LI: 21,
  LT: 20,
  LU: 20,
  LV: 21,
  MA: 28,
  MC: 27,
  MT: 31,
  NL: 18,
  NO: 15,
  PL: 28,
  PT: 25,
  RO: 24,
  SA: 24,
  SE: 24,
  SI: 19,
  SK: 24,
  SM: 27,
  TN: 24,
  TR: 26,
};

/** The right length for the country, when we know it, and a checksum that fits. */
export function isIban(value: string): boolean {
  const text = value.replace(/[\s-]/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(text)) return false;
  const length = IBAN_LENGTHS[text.slice(0, 2)];
  if (length !== undefined && text.length !== length) return false;
  let remainder = 0;
  for (const character of text.slice(4) + text.slice(0, 4)) {
    for (const digit of String(parseInt(character, 36))) {
      remainder = (remainder * 10 + Number(digit)) % 97;
    }
  }
  return remainder === 1;
}

const OCTET = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)';
const IPV4 = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}(?:/\\d{1,2})?$`);
const IPV6 = /^[0-9a-f:]{2,39}(?:\/\d{1,3})?$/i;
export function isIp(value: string): boolean {
  const text = value.trim();
  if (IPV4.test(text)) return true;
  const address = text.split('/')[0] ?? '';
  const groups = address.split(':');
  return (
    IPV6.test(text) &&
    groups.every((group) => group.length <= 4) &&
    (address.includes('::') ? groups.length >= 3 && groups.length <= 9 : groups.length === 8)
  );
}

export const isUrl = (value: string): boolean =>
  /^(?:https?:\/\/|www\.)[^\s/]{3,}/i.test(value.trim());

const WORD = "\\p{Lu}[\\p{L}\\p{M}'’.-]{0,40}";
const PARTICLE = '(?:(?:de|du|la|le|van|von|der|den|di|da|del|el|bin|ben) ){0,3}';
const FULL_NAME = new RegExp(`^${WORD}(?: ${PARTICLE}${WORD}){1,2}$`, 'u');
const NAME_IN_A_LIST = new RegExp(`^${PARTICLE}${WORD}(?: ${WORD})?, ${WORD}(?: ${WORD})?$`, 'u');
/** Two or three capitalised words without digits, or `KARIM, Nadia`. */
export const isFullName = (value: string): boolean =>
  FULL_NAME.test(value.trim()) || NAME_IN_A_LIST.test(value.trim());

const CAPITALISED = new RegExp(`^${PARTICLE}${WORD}$`, 'u');
/** Could be a first or last name. So could a label: good for doubt, not for a suggestion. */
export const mayBeName = (value: string): boolean =>
  /\p{Ll}/u.test(value) && CAPITALISED.test(value.trim());

/** `31/12/1990`, `31.12.1990` or `1990-12-31`, as `1990-12-31`; null for anything else. */
export function writtenDate(value: string): string | null {
  const text = value.trim();
  const iso = /^(\d{4})[-/.](\d{2})[-/.](\d{2})$/.exec(text);
  if (iso) return iso.slice(1).join('-');
  const local = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(text);
  return local ? `${local[3]}-${local[2]?.padStart(2, '0')}-${local[1]?.padStart(2, '0')}` : null;
}

const ONE_NAME = new RegExp(`^${PARTICLE}${WORD}(?:[ -]${WORD})?$`, 'iu');
/** One name, such as `Nadia`. Only means something when the column's name says it too. */
export const isOneName = (value: string): boolean =>
  value.trim().length <= 60 && ONE_NAME.test(value.trim());

export function words(value: string): string[] {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/ß/g, 'ss')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '');
}

/** A number and a word such as `street`, `rue`, `calle` or `…strasse`. */
export const isStreet = (value: string): boolean =>
  /\d/.test(value) &&
  value.length <= 200 &&
  words(value.replace(/^\s*c\//i, 'calle ')).some(
    (word) => STREETS.has(word) || /.(?:strasse|str|weg|platz|gasse)$/.test(word),
  );

const COMPANY_ENDINGS = new Set(
  list(
    'inc, ltd, llc, plc, corp, gmbh, ag, kg, sarl, sas, sa, sl, slu, bv, nv, spa, srl, eurl, oy, ab',
  ),
);
export const isCompany = (value: string): boolean => {
  const last = words(value).at(-1);
  return (
    last !== undefined &&
    value.length <= 120 &&
    COMPANY_ENDINGS.has(last) &&
    /\s/.test(value.trim())
  );
};

const KNOWN_SECRET =
  /^(?:\$2[aby]\$|\$argon2|\$scrypt|SCRAM-SHA-256\$|sk_|pk_|rk_|ghp_|gho_|github_pat_|glpat-|xox[abp]-|AKIA|eyJ[A-Za-z0-9_-]{10})/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const isUuid = (value: string): boolean => UUID.test(value.trim());

/** Long and random, like a key or a hash, and not a UUID. */
export function isSecret(value: string): boolean {
  const text = value.trim();
  if (KNOWN_SECRET.test(text)) return true;
  if (text.length < 20 || text.length > 4096 || !/^[A-Za-z0-9+/_=.~-]+$/.test(text)) return false;
  if (isUuid(text) || !/\d/.test(text) || !/[A-Za-z]/.test(text)) return false;
  return randomness(text) >= 3.4;
}

/** Shannon's entropy, in bits for each character. English words give about 2.5 to 3.2. */
function randomness(text: string): number {
  const counts = new Map<string, number>();
  for (const character of text) counts.set(character, (counts.get(character) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values())
    bits -= (count / text.length) * Math.log2(count / text.length);
  return bits;
}
