import { readPath, writePath } from './path.ts';
import { looksLikeData, suggestedAction } from '../detect/index.ts';
import type { Kind } from '../detect/index.ts';
import type { ColumnType } from '../types.ts';

/** What a column can be replaced with (FR-MSK-01). The names are stored in decisions. */
export const MASK_KINDS = [
  'name',
  'email',
  'phone',
  'address',
  'company',
  'date_of_birth',
  'date',
  'amount',
  'card',
  'iban',
  'ip',
  'url',
  'identifier',
  'free_text',
  'json',
  'blank',
] as const;

export type MaskKind = (typeof MASK_KINDS)[number];

export const NAME_PARTS = ['full', 'first', 'last'] as const;
export const ADDRESS_PARTS = ['full', 'street', 'postcode', 'city'] as const;
export const PHONE_FORMATS = ['FR', 'US', 'undialable'] as const;

export type NamePart = (typeof NAME_PARTS)[number];
export type AddressPart = (typeof ADDRESS_PARTS)[number];
export type PhoneFormat = (typeof PHONE_FORMATS)[number];

/** Kinds that replace one text, wherever it is: in a column or inside JSON. */
export type TextMask =
  | { kind: 'name'; part: NamePart }
  | { kind: 'email' }
  | { kind: 'phone'; format: PhoneFormat | null }
  | { kind: 'address'; part: AddressPart }
  | { kind: 'company' }
  | { kind: 'card'; valid: boolean }
  | { kind: 'iban'; valid: boolean }
  | { kind: 'ip'; version: 6 | null }
  | { kind: 'url' }
  | { kind: 'identifier' }
  | { kind: 'free_text' };

export type PathMask = TextMask | { kind: 'date_of_birth' } | { kind: 'amount' };

export type PathRule = { do: 'keep' } | { do: 'remove' } | { do: 'mask'; mask: PathMask };

/**
 * `basedOn` names a column of the same table that says which person or thing the row is about.
 * Names, places and moved dates then come from that column, so they agree with each other.
 */
export type Mask = (
  | PathMask
  | { kind: 'date' }
  | { kind: 'json'; paths: ReadonlyMap<string, PathRule> }
  | { kind: 'blank' }
) & { basedOn: string | null };

/** Why a mask was refused, for the reviewer. Holds no value they typed. */
export class InvalidMaskError extends Error {
  override readonly name = 'InvalidMaskError';
}

type Options = Readonly<Record<string, unknown>>;

const BASED: ReadonlySet<MaskKind> = new Set(['name', 'email', 'address', 'date']);
const OWN_OPTIONS: Partial<Record<MaskKind, string>> = {
  name: 'part',
  address: 'part',
  phone: 'format',
  card: 'valid',
  iban: 'valid',
  ip: 'version',
  json: 'paths',
};

export const isMaskKind = (text: string): text is MaskKind =>
  (MASK_KINDS as readonly string[]).includes(text);

/** Reads a stored decision. Anything it doesn't know is refused, never ignored. */
export function readMask(kind: string, options: Options): Mask {
  if (!isMaskKind(kind)) throw new InvalidMaskError('There is no such kind of fake.');
  for (const name of Object.keys(options)) {
    if (name === OWN_OPTIONS[kind] || (name === 'basedOn' && BASED.has(kind))) continue;
    throw new InvalidMaskError(`This kind of fake has an option it doesn’t know.`);
  }
  const { basedOn = null } = options;
  if (basedOn !== null && (typeof basedOn !== 'string' || basedOn === '')) {
    throw new InvalidMaskError('“Based on” needs the name of a column.');
  }
  if (kind === 'date') return { kind, basedOn };
  if (kind === 'blank') return { kind, basedOn };
  if (kind === 'json') return { kind, paths: readPaths(options.paths), basedOn };
  return { ...readPathMask(kind, options), basedOn };
}

function readPathMask(kind: PathMask['kind'], options: Options): PathMask {
  switch (kind) {
    case 'name':
      return { kind, part: oneOf(NAME_PARTS, options.part, 'full') };
    case 'address':
      return { kind, part: oneOf(ADDRESS_PARTS, options.part, 'full') };
    case 'phone':
      return { kind, format: oneOf([...PHONE_FORMATS, null], options.format, null) };
    case 'ip':
      return { kind, version: oneOf([6, null], options.version, null) };
    case 'card':
    case 'iban':
      return { kind, valid: oneOf([true, false], options.valid, false) };
    case 'email':
    case 'company':
    case 'date_of_birth':
    case 'amount':
    case 'url':
    case 'identifier':
    case 'free_text':
      return { kind };
  }
}

function oneOf<T>(allowed: readonly T[], value: unknown, usual: T): T {
  if (value === undefined) return usual;
  const found = allowed.find((one) => one === value);
  if (found === undefined) throw new InvalidMaskError('An option has a value that isn’t possible.');
  return found;
}

const IN_JSON: ReadonlySet<MaskKind> = new Set(
  MASK_KINDS.filter((kind) => !['date', 'json', 'blank'].includes(kind)),
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readPaths(value: unknown): Map<string, PathRule> {
  const rules = new Map<string, PathRule>();
  if (value === undefined) return rules;
  if (!isRecord(value)) throw new InvalidMaskError('Paths need a list of rules.');
  for (const [text, rule] of Object.entries(value)) {
    const path = readPath(text);
    if (path === null) throw new InvalidMaskError('A path can’t be read. Example: $.contact.email');
    // It would put someone's data into our database, and the value is left out anyway (ADR-021).
    if (path.some((key) => key !== null && looksLikeData(key))) {
      throw new InvalidMaskError('A path has a key that looks like data itself.');
    }
    rules.set(writePath(path), readPathRule(rule));
  }
  return rules;
}

function readPathRule(rule: unknown): PathRule {
  if (!isRecord(rule)) throw new InvalidMaskError('A path has no rule.');
  const { do: what, kind, ...options } = rule;
  if (what === 'keep' || what === 'remove') {
    if (kind !== undefined || Object.keys(options).length > 0) {
      throw new InvalidMaskError('Only a masked path has a kind of fake.');
    }
    return { do: what };
  }
  if (what !== 'mask' || typeof kind !== 'string' || !isMaskKind(kind) || !IN_JSON.has(kind)) {
    throw new InvalidMaskError('A path is kept, removed or masked with a kind of fake.');
  }
  const { basedOn, ...mask } = readMask(kind, options);
  if (basedOn !== null) throw new InvalidMaskError('A path can’t be based on another column.');
  return { do: 'mask', mask: mask as PathMask };
}

const TEXT_KINDS: readonly MaskKind[] = [
  'name',
  'email',
  'phone',
  'address',
  'company',
  'card',
  'iban',
  'ip',
  'url',
  'identifier',
  'free_text',
  'json',
  'blank',
];

/** The kinds that fit a type (FR-MSK-05). Where there is no useful fake, only a blank is left. */
export function masksFor({ family, base, range, problem }: ColumnType): readonly MaskKind[] {
  if (problem !== null) return [];
  if (range) return family === 'date' ? ['date', 'blank'] : ['blank'];
  switch (family) {
    case 'text':
      // One character, or words that must follow the rules of ltree.
      return base === 'char' || base === 'ltree' ? ['blank'] : TEXT_KINDS;
    case 'integer':
      if (base === 'oid') return ['blank'];
      return base === 'int2' ? ['amount', 'blank'] : ['identifier', 'amount', 'blank'];
    case 'number':
      return ['amount', 'blank'];
    case 'date':
      return ['date_of_birth', 'date', 'blank'];
    case 'uuid':
      return ['identifier', 'blank'];
    case 'json':
      return ['json', 'blank'];
    case 'network':
      return base === 'inet' || base === 'cidr' ? ['ip', 'blank'] : ['identifier', 'blank'];
    case 'boolean':
    case 'time':
    case 'binary':
    case 'geometry':
    case 'enum':
    case 'document':
    case 'other':
      return ['blank'];
  }
}

const NAME_HINTS: readonly (readonly [NamePart, RegExp])[] = [
  ['first', /first|given|prenom|prénom|vorname/i],
  ['last', /last|family|surname|nom_de_famille|nachname|apellido/i],
];
const ADDRESS_HINTS: readonly (readonly [AddressPart, RegExp])[] = [
  ['postcode', /post_?code|zip|postal|plz/i],
  ['city', /city|town|ville|ciudad|stadt/i],
  ['street', /street|rue|calle|line_?\d/i],
];

const hinted = <T>(hints: readonly (readonly [T, RegExp])[], column: string): T | undefined =>
  hints.find(([, pattern]) => pattern.test(column))?.[0];

/** A first proposal for a column that looks like `kind`; null: nothing to mask. A person decides. */
export function suggestMask(
  kind: Kind,
  column: string,
  type: ColumnType,
): { kind: MaskKind; options: Record<string, unknown> } | null {
  const possible = masksFor(type);
  if (possible.length === 0 || suggestedAction(kind) !== 'mask') return null;
  const wanted = isMaskKind(kind) && possible.includes(kind) ? kind : undefined;
  const fits =
    wanted ??
    (['identifier', 'free_text', 'amount', 'date'] as const).find(
      (one) => possible.includes(one) && !(one === 'identifier' && type.family === 'text'),
    ) ??
    'blank';
  const part =
    fits === 'name'
      ? hinted(NAME_HINTS, column)
      : fits === 'address'
        ? hinted(ADDRESS_HINTS, column)
        : undefined;
  return { kind: fits, options: part === undefined ? {} : { part } };
}
