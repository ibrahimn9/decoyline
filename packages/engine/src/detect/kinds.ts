/** What a column seems to hold. The names are stored, shown and used to choose a mask. */
export const KINDS = [
  'email',
  'phone',
  'name',
  'address',
  'company',
  'date_of_birth',
  'card',
  'iban',
  'ip',
  'url',
  'identifier',
  'secret',
  'free_text',
  'json',
  'opaque',
  'plain',
] as const;

export type Kind = (typeof KINDS)[number];

/** Nothing here is a decision: a person makes it (BR-10). */
export type SuggestedAction = 'mask' | 'keep' | 'leave_out';

/**
 * `opaque` is data nobody can check or replace: files, positions, search indexes, JSON whose keys
 * are data.
 */
export function suggestedAction(kind: Kind): SuggestedAction {
  if (kind === 'plain') return 'keep';
  return kind === 'secret' || kind === 'opaque' ? 'leave_out' : 'mask';
}

/** In the plural, for "98 of 100 values look like …". */
export const KIND_WORDS: Readonly<Record<Kind, string>> = {
  email: 'email addresses',
  phone: 'phone numbers',
  name: 'names of people',
  address: 'postal addresses',
  company: 'company names',
  date_of_birth: 'dates of birth',
  card: 'card numbers',
  iban: 'bank accounts (IBAN)',
  ip: 'IP addresses',
  url: 'web addresses',
  identifier: 'identifiers',
  secret: 'passwords or keys',
  free_text: 'free text',
  json: 'JSON',
  opaque: 'data that can’t be checked',
  plain: 'plain data',
};
