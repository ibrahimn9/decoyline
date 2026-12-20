// Invented values for the detection set. Seeded, so every run judges the same columns. Written
// apart from the detectors: they must recognise ordinary data, not their own examples.

export type Language = 'en' | 'fr' | 'es' | 'de';

/** A small generator of repeatable numbers (mulberry32). */
export function numbersFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const split = (text: string) => text.split(',').map((word) => word.trim());

const FIRST: Record<Language, string[]> = {
  en: split('Olivia,Jack,Amelia,Harry,Priya,Noah,Chloe,Liam,Grace,Owen,Ruby,Ethan,Mia,Leo,Ava'),
  fr: split('Camille,Léa,Hugo,Zoé,Amine,Chloé,Jules,Inès,Théo,Manon,Lucas,Yasmine,Noé,Anaïs'),
  es: split('Lucía,Mateo,Sofía,Íñigo,Valeria,Álvaro,Carmen,Diego,Noa,Martín,Ximena,Pablo,Alba'),
  de: split('Emma,Jürgen,Mia,Lukas,Käthe,Finn,Leyla,Jonas,Greta,Till,Änne,Moritz,Frieda,Emil'),
};
const LAST: Record<Language, string[]> = {
  en: split("Walker,O'Brien,Patel,Hughes,Smith-Jones,Cole,Baker,Murphy,Reid,Shaw,Okafor,Lloyd"),
  fr: split("Lefèvre,Moreau,Benali,Girard,d'Arcy,Roux,Le Gall,Fontaine,Petit,Garnier,Colin"),
  es: split('Fernández,Ruiz,de la Torre,Ortega,Núñez,Vidal,Castro,Iglesias,Gil,Molina,Peña'),
  de: split('Müller,Schäfer,von Berg,Koch,Weiß,Richter,Yılmaz,Krüger,Lang,Busch,Hoffmann'),
};
const CITY: Record<Language, string[]> = {
  en: split('Leeds,Bristol,York,Norwich,Swansea,Bath'),
  fr: split('Lyon,Nantes,Saint-Étienne,Lille,Pau,Brest'),
  es: split('Sevilla,Bilbao,La Coruña,Murcia,Gijón,Lugo'),
  de: split('Köln,Bremen,Bad Homburg,Ulm,Jena,Essen'),
};
const COMPANY: Record<Language, string[]> = {
  en: split('Northfield Tools Ltd,Harbour & Sons,Bluebell Catering LLC,Oakline plc,Finch Media'),
  fr: split('Boulangerie Morel SARL,Transports Vidal SAS,Atelier du Pont,Menuiserie Colin SA'),
  es: split('Panadería Gil SL,Talleres Ruiz,Aceites del Sur SA,Construcciones Vidal SL'),
  de: split('Bäckerei Lang GmbH,Krüger Maschinenbau AG,Gärtnerei Koch,Busch & Söhne KG'),
};
const WORDS: Record<Language, string[]> = {
  en: split('called,about,the,late,parcel,and,asked,for,a,refund,because,her,address,was,wrong'),
  fr: split('a,appelé,pour,le,colis,en,retard,et,demande,un,remboursement,car,son,adresse,change'),
  es: split('llamó,por,el,paquete,que,llegó,tarde,y,pide,un,reembolso,porque,su,casa,cambió'),
  de: split('rief,wegen,dem,Paket,an,und,möchte,eine,Erstattung,weil,die,Anschrift,falsch,war'),
};
const DOMAINS = split('example.com,mail.example.org,example.net,post.example.de,correo.example.es');

const plain = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[^a-zA-Z]/g, '')
    .toLowerCase();

export interface Tools {
  language: Language;
  random: () => number;
}
export type Generator = (tools: Tools, row: number) => string;

const int = ({ random }: Tools, from: number, to: number) =>
  from + Math.floor(random() * (to - from + 1));
const pick = <T>(tools: Tools, list: readonly T[]): T => list[int(tools, 0, list.length - 1)] as T;
const digits = (tools: Tools, count: number) =>
  Array.from({ length: count }, () => int(tools, 0, 9)).join('');
const two = (n: number) => String(n).padStart(2, '0');
const date = (tools: Tools, from: number, to: number) =>
  `${int(tools, from, to)}-${two(int(tools, 1, 12))}-${two(int(tools, 1, 28))}`;
const hex = (tools: Tools, length: number) =>
  Array.from({ length }, () => int(tools, 0, 15).toString(16)).join('');
const oneOf = (text: string): Generator => {
  const list = split(text);
  return (tools) => pick(tools, list);
};

const first: Generator = (t) => pick(t, FIRST[t.language]);
const last: Generator = (t) => pick(t, LAST[t.language]);
const email: Generator = (t, row) =>
  `${plain(first(t, row))}${pick(t, ['.', '_', ''])}${plain(last(t, row))}${int(t, 1, 99)}@${pick(t, DOMAINS)}`;

const phone: Generator = (t) => {
  switch (t.language) {
    case 'en':
      return pick(t, [
        `07${digits(t, 3)} ${digits(t, 6)}`,
        `+44 20 ${digits(t, 4)} ${digits(t, 4)}`,
      ]);
    case 'fr':
      return pick(t, [
        `06 ${[1, 2, 3, 4].map(() => digits(t, 2)).join(' ')}`,
        `+336${digits(t, 8)}`,
      ]);
    case 'es':
      return pick(t, [`6${digits(t, 2)} ${digits(t, 3)} ${digits(t, 3)}`, `+34 6${digits(t, 8)}`]);
    case 'de':
      return pick(t, [`0171 ${digits(t, 7)}`, `+49 30 ${digits(t, 7)}`, `0221/${digits(t, 6)}`]);
  }
};

const street: Generator = (t, row) => {
  const n = int(t, 1, 180);
  const name = last(t, row);
  switch (t.language) {
    case 'en':
      return `${n} ${name} ${pick(t, ['Road', 'Street', 'Close', 'Lane'])}`;
    case 'fr':
      return `${n}${pick(t, ['', ' bis'])} ${pick(t, ['rue', 'avenue', 'cours'])} ${name}`;
    case 'es':
      return `${pick(t, ['Calle', 'C/', 'Avenida'])} ${name}, ${n}`;
    case 'de':
      return `${plain(name)}${pick(t, ['straße', 'weg', ' Allee'])} ${n}`;
  }
};

const iban: Generator = (t) => {
  const [country, length] = { en: ['GB', 18], fr: ['FR', 23], es: ['ES', 20], de: ['DE', 18] }[
    t.language
  ] as [string, number];
  const body = country === 'GB' ? `NWBK${digits(t, 14)}` : digits(t, length);
  const asDigits = Array.from(`${body}${country}00`, (c) => String(parseInt(c, 36))).join('');
  const rest = Array.from(asDigits).reduce((r, d) => (r * 10 + Number(d)) % 97, 0);
  return `${country}${two(98 - rest)}${body}`;
};

const card: Generator = (t) => {
  const start = `4${digits(t, 14)}`;
  const sum = Array.from(start).reduce((total, d, i) => {
    const n = Number(d) * (i % 2 === 0 ? 2 : 1);
    return total + (n > 9 ? n - 9 : n);
  }, 0);
  return `${start}${(10 - (sum % 10)) % 10}`;
};

const prose =
  (from: number, to: number): Generator =>
  (t, row) =>
    `${first(t, row)} ${Array.from({ length: int(t, from, to) }, () => pick(t, WORDS[t.language])).join(' ')}.`;

/** The text form a date of birth often has when it isn't stored as a date. */
const writtenBirth: Generator = (t) =>
  `${two(int(t, 1, 28))}${t.language === 'de' ? '.' : '/'}${two(int(t, 1, 12))}${t.language === 'de' ? '.' : '/'}${int(t, 1940, 2006)}`;

export const GENERATORS = {
  first,
  last,
  fullName: (t, row) => `${first(t, row)} ${last(t, row)}`,
  lastFirst: (t, row) => `${last(t, row).toUpperCase()}, ${first(t, row)}`,
  login: (t, row) => `${plain(first(t, row)).slice(0, 1)}${plain(last(t, row))}${int(t, 1, 99)}`,
  email,
  someEmail: (t, row) => (t.random() < 0.4 ? email(t, row) : pick(t, ['web', 'shop', 'n/a'])),
  phone,
  phoneDigits: (t) => `33${digits(t, 9)}`,
  birth: (t) => date(t, 1935, 2007),
  writtenBirth,
  birthYear: (t) => String(int(t, 1935, 2007)),
  street,
  city: (t) => pick(t, CITY[t.language]),
  postcode: (t) => (t.language === 'en' ? `LS${int(t, 1, 29)} ${int(t, 1, 9)}AB` : digits(t, 5)),
  wholeAddress: (t, row) => `${street(t, row)}, ${digits(t, 5)} ${pick(t, CITY[t.language])}`,
  company: (t) => pick(t, COMPANY[t.language]),
  iban,
  card,
  maskedCard: (t) => `**** **** **** ${digits(t, 4)}`,
  ip: (t) => `203.0.113.${int(t, 1, 254)}`,
  url: (t, row) => `https://example.com/u/${plain(last(t, row))}${row}`,
  nationalId: (t) => pick(t, [`${digits(t, 8)}${pick(t, ['A', 'K', 'Z'])}`, digits(t, 13)]),
  reference: (t) => `C-${digits(t, 6)}`,
  uuid: (t) => `${hex(t, 8)}-${hex(t, 4)}-4${hex(t, 3)}-a${hex(t, 3)}-${hex(t, 12)}`,
  hash: (t) => `$2b$12$${hex(t, 53)}`,
  token: (t) => hex(t, 40),
  shortSecret: (t, row) => `${plain(last(t, row))}${digits(t, 2)}!`,
  note: prose(7, 16),
  shortNote: prose(1, 3),
  profile: (t, row) => JSON.stringify({ mail: email(t, row), theme: 'dark', age: int(t, 18, 90) }),
  settings: (t) => JSON.stringify({ theme: pick(t, ['dark', 'light']), columns: int(t, 2, 5) }),
  byEmail: (t, row) => JSON.stringify({ [email(t, row)]: true }),
  status: oneOf('new,paid,sent,closed'),
  gender: oneOf('f,m,x'),
  faith: oneOf('none,catholic,muslim,jewish,other'),
  illness: oneOf('asthma,diabetes,none,migraine'),
  country: oneOf('FR,DE,ES,GB,IT'),
  currency: oneOf('EUR,GBP,USD'),
  product: (t) =>
    `${pick(t, ['Oak', 'Steel', 'Blue', 'Small'])} ${pick(t, ['chair', 'lamp', 'table'])} ${int(t, 100, 999)}`,
  sku: (t) => `${pick(t, ['AB', 'CX', 'ZR'])}-${digits(t, 4)}-${pick(t, ['S', 'M', 'L'])}`,
  version: (t) => `${int(t, 1, 9)}.${int(t, 0, 20)}.${int(t, 0, 9)}`,
  number: (t) => String(int(t, 1, 50_000)),
  amount: (t) => `${int(t, 1, 900)}.${digits(t, 2)}`,
  recent: (t) => date(t, 2022, 2026),
  flag: oneOf('true,false'),
  time: (t) => `${two(int(t, 0, 23))}:${two(int(t, 0, 59))}:00`,
} satisfies Record<string, Generator>;

export type GeneratorName = keyof typeof GENERATORS;
