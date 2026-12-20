import { describe, expect, it } from 'vitest';

import { suggest, suggestedAction } from '../src/detect/index.ts';
import type { ColumnToJudge } from '../src/detect/index.ts';
import { Original } from '../src/original.ts';
import type { Family } from '../src/types.ts';

const many = (n: number, make: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => make(i));

function judge(
  name: string,
  values: string[] = [],
  family: Family = 'text',
  more: Partial<ColumnToJudge> = {},
) {
  const [table = '', column = ''] = name.split('.');
  return suggest({
    table,
    column,
    type: { family, array: false, range: false, problem: null },
    inKey: false,
    values: values.map((value) => new Original(value)),
    today: '2026-12-20',
    ...more,
  });
}

const FIRST = [
  'Nadia',
  'Élodie',
  'Jorge',
  'Lena',
  'Omar',
  'Sofia',
  'Anton',
  'Maya',
  'Pierre',
  'Ines',
];
const LAST = [
  'Karim',
  'Dupont',
  'García',
  'Schmidt',
  'Haddad',
  'Rossi',
  'Weber',
  'Lopez',
  'Martin',
  'Vogel',
];
const fullNames = many(100, (i) => `${FIRST[i % 10]} ${LAST[Math.floor(i / 10)]}`);
const emails = many(100, (i) => `person${i}@example.com`);

describe('suggestions (LLD 2 §4)', () => {
  it('adds the name, the table and the values', () => {
    expect(judge('customers.email', emails)).toEqual({
      kind: 'email',
      confidence: 100,
      reason: 'The name suggests email addresses; 100 of 100 values look like email addresses',
    });
    expect(judge('t.x', emails)).toMatchObject({ kind: 'email', confidence: 60 });
    expect(judge('orders.email', [])).toMatchObject({ kind: 'email', confidence: 40 });
    expect(judge('customers.email', [])).toMatchObject({ kind: 'email', confidence: 50 });
    const some = [...emails.slice(0, 30), ...many(70, (i) => `order ${i}`)];
    expect(judge('orders.contact_email', some)).toMatchObject({ kind: 'email', confidence: 70 });
    expect(judge('t.x', some)).toMatchObject({ kind: null });
  });

  it.each([
    ['customers.adresse_mail', 'email'],
    ['clients.dateNaissance', 'date_of_birth'],
    ['kunden.Geburtsdatum', 'date_of_birth'],
    ['t.born_at', 'date_of_birth'],
    ['t.teléfono_movil', 'phone'],
    ['t.handynummer', 'phone'],
    ['t.customerLastName2', 'name'],
    ['t.apellidos', 'name'],
    ['t.codigo_postal', 'address'],
    ['t.Straße', 'address'],
    ['t.adresse_ip', 'ip'],
    ['t.mot_de_passe', 'secret'],
    ['t.contraseña', 'secret'],
    ['t.remarques', 'free_text'],
    ['t.passport_number', 'identifier'],
    ['t.raison_sociale', 'company'],
  ])('reads the name %s as %s', (name, kind) => {
    const family = kind === 'date_of_birth' ? 'date' : 'text';
    expect(judge(name, [], family)).toMatchObject({ kind });
  });

  it('knows whose name it is', () => {
    expect(judge('users.name', fullNames)).toMatchObject({ kind: 'name', confidence: 100 });
    expect(
      judge(
        'users.first_name',
        many(50, (i) => FIRST[i % 10] ?? ''),
      ),
    ).toMatchObject({
      kind: 'name',
      confidence: 100,
    });
    expect(
      judge(
        'products.name',
        many(100, (i) => `Blue chair ${i}`),
      ),
    ).toMatchObject({ kind: null });
  });

  it('does not take a column about an email for an email', () => {
    expect(judge('users.email_verified', ['true', 'false'], 'boolean')).toMatchObject({
      kind: 'plain',
    });
    expect(judge('users.email_sent_at', ['2024-01-01'], 'date')).toMatchObject({ kind: 'plain' });
  });

  it('never suggests keeping sensitive data, however few values it has', () => {
    const few = many(100, (i) => ['a', 'b'][i % 2] ?? '');
    expect(judge('orders.status', few)).toMatchObject({ kind: 'plain', confidence: 70 });
    for (const name of [
      'gender',
      'religion',
      'diagnostic',
      'estado_civil',
      'Krankheit',
      'salary',
    ]) {
      for (const family of ['text', 'enum', 'integer', 'boolean'] as const) {
        expect(judge(`people.${name}`, few, family), name).toMatchObject({ kind: null });
      }
    }
  });

  it('does not suggest keeping a column where some values look personal', () => {
    const values = many(100, (i) => (i % 4 === 0 ? 'owner@example.com' : 'none'));
    expect(judge('t.x', values)).toMatchObject({ kind: null });
  });

  it('does not suggest keeping a short list with even one recognisable value', () => {
    for (const rare of ['owner@example.com', '+33 6 12 34 56 78', 'GB82 WEST 1234 5698 7654 32']) {
      const values = many(100, (i) => (i === 50 ? rare : (['new', 'paid'][i % 2] ?? '')));
      const found = judge('orders.status', values);
      expect(found, rare).toMatchObject({ kind: null });
      expect(found.reason).toMatch(/^1 of 100 values look like/);
    }
  });

  it('sees dates of birth without a telling name', () => {
    const births = many(100, (i) => `${1950 + (i % 50)}-03-0${1 + (i % 9)}`);
    expect(judge('t.d', births, 'date')).toMatchObject({ kind: 'date_of_birth', confidence: 60 });
    const recent = many(100, (i) => `${2020 + (i % 6)}-03-01`);
    expect(judge('t.d', recent, 'date')).toMatchObject({ kind: 'plain' });
  });

  it('treats keys as identifiers, unless they clearly hold something else', () => {
    const inKey = { inKey: true };
    expect(judge('orders.customer_id', ['1', '2'], 'integer', inKey)).toMatchObject({
      kind: 'identifier',
      confidence: 90,
    });
    expect(judge('users.email', emails, 'text', inKey)).toMatchObject({ kind: 'email' });
  });

  it('suggests leaving out secrets and what nobody can check', () => {
    const keys = many(50, (i) => `f3a9c17be05d4286a1c9e7034bd85f${10 + i}`);
    const secret = judge('users.password_hash', keys);
    expect(secret).toMatchObject({ kind: 'secret', confidence: 100 });
    expect(suggestedAction('secret')).toBe('leave_out');
    expect(judge('t.x', [], 'binary')).toMatchObject({ kind: 'opaque' });
    expect(judge('t.x', [], 'geometry')).toMatchObject({ kind: 'opaque' });
    expect(suggestedAction('opaque')).toBe('leave_out');
  });

  it('recognises long text', () => {
    const notes = many(60, (i) => `Customer ${i} called about the late parcel and wants a refund`);
    expect(judge('t.x', notes)).toMatchObject({ kind: 'free_text', confidence: 70 });
    expect(judge('tickets.notes', notes)).toMatchObject({ kind: 'free_text', confidence: 100 });
  });

  it('gives no suggestion for a type it does not know', () => {
    const type = { family: 'other', array: false, range: false, problem: 'unknown type' } as const;
    expect(judge('users.email', emails, 'text', { type })).toEqual({
      kind: null,
      confidence: 0,
      reason: 'unknown type',
    });
  });
});

describe('JSON', () => {
  it('counts the paths that look personal, without naming them', () => {
    const documents = many(40, (i) =>
      JSON.stringify({ contact: { email: `p${i}@example.com` }, tags: ['new', 'old'], n: i }),
    );
    expect(judge('orders.details', documents, 'json')).toEqual({
      kind: 'json',
      confidence: 80,
      reason: 'JSON with 3 paths; 1 with email addresses',
    });
  });

  it('suggests leaving out JSON whose keys are data', () => {
    const byEmail = many(5, (i) => JSON.stringify({ [`p${i}@example.com`]: true }));
    const manyKeys = many(300, (i) => JSON.stringify({ [`key${i}x`]: i }));
    for (const values of [byEmail, manyKeys]) {
      const found = judge('t.x', values, 'json');
      expect(found).toMatchObject({ kind: 'opaque' });
      expect(found.reason).not.toMatch(/example|key1/);
    }
  });

  it('survives values that were cut and very deep ones', () => {
    const deep = '['.repeat(5_000) + ']'.repeat(5_000);
    expect(judge('t.x', ['{"a": "b', deep], 'json')).toMatchObject({ kind: 'json' });
  });
});

it('never puts a value in the reason (BR-31)', () => {
  const families: Family[] = ['text', 'json', 'integer', 'date', 'network', 'uuid', 'document'];
  const values = [
    'CANARY-x',
    'canary@example.com',
    '{"CANARY-key":"CANARY-v"}',
    '4242424242424242',
  ];
  for (const family of families) {
    for (const column of ['x', 'email', 'name', 'phone', 'notes', 'password']) {
      expect(judge(`users.${column}`, values, family).reason).not.toMatch(/canary|4242/i);
    }
  }
});
