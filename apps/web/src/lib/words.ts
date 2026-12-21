/** `120,961` */
export const number = (n: number): string => n.toLocaleString('en-US');

/** `3 columns`, `1 column` */
export const many = (n: number, one: string, more = `${one}s`): string =>
  `${number(n)} ${n === 1 ? one : more}`;

export function bytes(n: number): string {
  const units = ['bytes', 'kB', 'MB', 'GB', 'TB'];
  let size = n;
  let unit = 0;
  while (size >= 1000 && unit < units.length - 1) {
    size /= 1000;
    unit += 1;
  }
  return `${size.toLocaleString('en-US', { maximumFractionDigits: size < 10 && unit > 0 ? 1 : 0 })} ${units[unit] ?? ''}`;
}

/** `0.1%`, `2%`, `12.5%` */
export const percent = (n: number): string =>
  `${n.toLocaleString('en-US', { maximumFractionDigits: 1 })}%`;

/** What a column seems to hold, and what a fake is made of. */
const KINDS: Readonly<Record<string, string>> = {
  name: 'Name',
  email: 'Email',
  phone: 'Phone',
  address: 'Address',
  company: 'Company',
  date_of_birth: 'Date of birth',
  date: 'Date, moved',
  amount: 'Amount, changed a little',
  card: 'Card number',
  iban: 'Bank account',
  ip: 'IP address',
  url: 'Web address',
  identifier: 'Identifier',
  free_text: 'Free text',
  json: 'JSON',
  blank: 'Empty',
  secret: 'Password or key',
  opaque: 'Can’t be checked',
  plain: 'No sign of personal data',
};
export const kindName = (kind: string): string => KINDS[kind] ?? kind.replaceAll('_', ' ');

/** The steps of a refresh (LLD 5 §1). */
const STEPS: Readonly<Record<string, string>> = {
  connect: 'Connecting to production, read-only',
  choose: 'Choosing the rows',
  structure: 'Reading the structure',
  create: 'Creating the tables',
  load: 'Masking and copying the rows',
  build: 'Building keys and indexes',
  check: 'Looking for original values',
  release: 'Releasing it',
};
export const stepName = (step: string | null): string =>
  step === null ? 'Waiting for its turn' : (STEPS[step] ?? step);

export const REFRESH_STATES = {
  queued: 'Waiting',
  reading: 'Reading',
  building: 'Building',
  checking: 'Checking',
  released: 'Passed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  retired: 'Passed, replaced since',
  withdrawn: 'Withdrawn',
} as const;

/** A name for a copy that PostgreSQL tools like too: `Zoé Lind` gives `zoe_copy`. */
export function copyName(person: string, taken: ReadonlySet<string>, skip = 0): string {
  const first = person
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .find((part) => part !== '');
  const base = `${(first ?? 'my').slice(0, 40)}_copy`;
  let left = skip;
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? base : `${base}_${n}`;
    if (taken.has(name)) continue;
    if (left === 0) return name;
    left -= 1;
  }
}
