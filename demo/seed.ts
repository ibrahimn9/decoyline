// Fills the demo with what a small team has after a few days: four people, decisions with a few
// columns still waiting, a slice, two released refreshes, copies and a schedule. Everything goes
// through the HTTP API, as the interface would send it. Usage: node demo/seed.ts <url> <token>
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [url = '', token = ''] = process.argv.slice(2);
if (url === '' || token === '') {
  process.stderr.write('usage: node demo/seed.ts <url> <welcome token>\n');
  process.exit(2);
}

/** Invented, and only for a demo bound to this machine. */
const PASSWORD = 'fernhill-demo-1';
const DOMAIN = 'fernhill.example';

interface Item {
  id: string;
}

/** One signed-in person: each keeps their own session cookie. */
class Person {
  #cookie = '';

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const answer = await fetch(`${url}${path}`, {
      method,
      headers: {
        cookie: this.#cookie,
        'x-decoyline-request': '1',
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    this.#cookie = answer.headers.get('set-cookie')?.split(';')[0] ?? this.#cookie;
    const text = await answer.text();
    if (!answer.ok) throw new Error(`${method} ${path} answered ${String(answer.status)}: ${text}`);
    return (text === '' ? null : JSON.parse(text)) as T;
  }

  async all<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    for (let after: string | null = ''; after !== null;) {
      const query: string = after === '' ? '' : `&after=${after}`;
      const page: { items: T[]; next?: string | null } = await this.call(
        'GET',
        `${path}?limit=200${query}`,
      );
      items.push(...page.items);
      after = page.next ?? null;
    }
    return items;
  }
}

async function until<T>(what: string, look: () => Promise<T | undefined>): Promise<T> {
  for (const end = Date.now() + 300_000; Date.now() < end;) {
    const found = await look();
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`waited too long for ${what}`);
}

const admin = new Person();
await admin.call('POST', `/v1/invitations/${token}`, {
  email: `rosa@${DOMAIN}`,
  name: 'Rosa Lindqvist',
  password: PASSWORD,
});

const source = await admin.call<Item>('POST', '/v1/sources', {
  name: 'Fernhill shop',
  host: 'sample',
  port: 5432,
  database: 'shop',
  username: 'decoyline_reader',
  password: 'reader_only',
  tls_mode: 'disable',
});
await until('the first read', async () => {
  const { checked_at } = await admin.call<{ checked_at: string | null }>(
    'GET',
    `/v1/sources/${source.id}`,
  );
  return checked_at ?? undefined;
});

async function joinAs(name: string, user: string, role: 'reviewer' | 'developer'): Promise<Person> {
  const { person, link } = await admin.call<{ person: Item; link: string }>('POST', '/v1/people', {
    email: `${user}@${DOMAIN}`,
    name,
  });
  await admin.call('PUT', `/v1/sources/${source.id}/roles/${person.id}`, { role });
  const someone = new Person();
  await someone.call('POST', `/v1/invitations/${new URL(link).hash.slice(1)}`, {
    password: PASSWORD,
  });
  return someone;
}
const tomas = await joinAs('Tomás Reyes', 'tomas', 'reviewer');
const priya = await joinAs('Priya Nair', 'priya', 'developer');
const sam = await joinAs('Sam Okoro', 'sam', 'developer');
// Invited, and hasn't used the link yet.
await admin.call('POST', '/v1/people', { email: `lee@${DOMAIN}`, name: 'Lee Park' });

interface Column extends Item {
  table: string;
  name: string;
  type: string;
  generated: boolean;
  problem: string | null;
  proposed_mask: { kind: string; options: Record<string, unknown> } | null;
}
const columns = await tomas.all<Column>(`/v1/sources/${source.id}/columns`);
const at = ({ table, name }: Column) => `${table}.${name}`;
// Free text nobody has looked at yet: the columns screen opens on these.
const waiting = new Set([
  'crm.customers.note',
  'sales.orders.delivery_note',
  'crm.sign_ins.user_agent',
]);
// Short codes that say nothing about a person: a fake would break what they mean.
const codes = new Set(['crm.attachments.subject_type', 'sales.countries.code']);
const masked = [];
const kept = [];
for (const column of columns) {
  if (waiting.has(at(column))) continue;
  const { id: column_id, type: for_type, proposed_mask } = column;
  if (column.problem !== null || column.generated) {
    kept.push({ column_id, for_type, state: 'left_out', reason: 'Can’t be copied' });
  } else if (codes.has(at(column))) {
    kept.push({
      column_id,
      for_type,
      state: 'kept',
      reason: 'A short code, nothing about a person',
    });
  } else if (proposed_mask) {
    const { kind: mask_kind, options } = proposed_mask;
    masked.push({ column_id, for_type, state: 'masked', mask_kind, options });
  } else {
    kept.push({ column_id, for_type, state: 'kept', reason: 'Not about a person' });
  }
}
await tomas.call('POST', `/v1/sources/${source.id}/column-rules`, { rules: masked });
await tomas.call('POST', `/v1/sources/${source.id}/column-rules`, { rules: kept });

const objects = await tomas.call<{ items: (Item & { fingerprint: string })[] }>(
  'GET',
  `/v1/sources/${source.id}/objects`,
);
// All but the last: one definition is still waiting.
for (const { id, fingerprint } of objects.items.slice(0, -1)) {
  await tomas.call('PUT', `/v1/objects/${id}/rule`, {
    fingerprint,
    keep: true,
    reason: 'Holds no personal data',
  });
}

const tables = await tomas.all<Item & { schema: string; name: string }>(
  `/v1/sources/${source.id}/tables`,
);
const customers = tables.find(({ schema, name }) => schema === 'crm' && name === 'customers');
if (!customers) throw new Error('crm.customers is missing from the sample');
await tomas.call('PUT', `/v1/sources/${source.id}/slice`, {
  root_table_id: customers.id,
  share: 10,
});
const plan = await tomas.call<Item>('POST', `/v1/sources/${source.id}/plans`);
await until('the plan', async () => {
  const { state } = await tomas.call<{ state: string }>('GET', `/v1/plans/${plan.id}`);
  if (state === 'failed') throw new Error('the plan failed');
  return state === 'done' ? state : undefined;
});

async function refresh(by: Person): Promise<Item> {
  const started = await by.call<Item>('POST', `/v1/sources/${source.id}/refreshes`);
  await until('the refresh', async () => {
    const { state, finished_at } = await by.call<{ state: string; finished_at: string | null }>(
      'GET',
      `/v1/refreshes/${started.id}`,
    );
    if (finished_at !== null && state !== 'released') throw new Error(`the refresh ${state}`);
    return state === 'released' ? state : undefined;
  });
  return started;
}
const copy = (by: Person, body: object) =>
  by.call<Item>('POST', `/v1/sources/${source.id}/copies?wait=60`, body);

await refresh(tomas);
await copy(priya, { name: 'checkout totals', shared: true, expires_in: '5d' });
await copy(sam, { name: 'sam' });
const latest = await refresh(admin);
await copy(sam, { name: 'refund bug 4821', expires_in: '2d' });
await copy(tomas, { name: 'review' });
await admin.call('PATCH', `/v1/sources/${source.id}`, { schedule: '0 3 * * 1-5' });

const state = {
  url,
  password: PASSWORD,
  source: source.id,
  refresh: latest.id,
  people: {
    admin: `rosa@${DOMAIN}`,
    reviewer: `tomas@${DOMAIN}`,
    developer: `priya@${DOMAIN}`,
  },
};
const folder = join(import.meta.dirname, '.state');
mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
