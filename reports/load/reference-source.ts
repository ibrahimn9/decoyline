// The reference source of requirements/03: an invented online shop of any size. Everything in it is
// computed from row numbers, so the same size gives the same data, and nobody in it exists.

import { cpus } from 'node:os';

import { literal, quoteIdent, sql } from '@decoyline/engine/sql';
import { withClient } from '@decoyline/testing';

/** A table, how many rows it has for each customer, and the query that makes some of them. */
interface Recipe {
  /** Without the transaction log while rows go in. */
  create: string;
  /** Rows for a number of customers. */
  rows: (customers: number) => number;
  /** Adds the rows numbered $1 to $2. $3 is the number of customers, $4 the number of products. */
  fill: string;
  /** After the rows, one after another. A new table written by SET LOGGED, and its new indexes,
   * need no transaction log either with wal_level = minimal, and are on the disk at commit. */
  after: readonly string[];
}

/** From 0 up to $2, the same for the same number: `any(i, 7, n)`. */
const HELPERS = `
CREATE SCHEMA made;
CREATE FUNCTION made.any(i bigint, salt integer, most bigint) RETURNS bigint
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN (hashint8extended(i, salt) & 9223372036854775807) % most;
-- Some customers buy much more than others.
CREATE FUNCTION made.customer(i bigint, salt integer, customers bigint) RETURNS bigint
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN 1 + floor(customers * power(made.any(i, salt, 1000000007) / 1000000007.0::float8, 1.2))::bigint;
CREATE FUNCTION made.uuid(i bigint, salt integer) RETURNS uuid
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN overlay(overlay(md5(i || ':' || salt) placing '4' from 13) placing '8' from 17)::uuid;
CREATE FUNCTION made.first(n bigint) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN (ARRAY['Adila','Bento','Carine','Dorval','Elska','Fenno','Gisela','Harun','Ilse','Joran',
    'Kaveh','Lioba','Marlo','Nadeem','Ottile','Perrin','Quirin','Romy','Solvei','Tamsin','Ulrich',
    'Vesna','Wim','Xenia','Yorick','Zelda','Anouk','Bastian','Corin','Delphe'])[1 + n % 30]
    || (ARRAY['','','','a','ne','o','is','elle','ko','ra'])[1 + n / 30 % 10];
CREATE FUNCTION made.last(n bigint) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN (ARRAY['Ander','Brock','Castel','Dun','Ever','Fair','Grim','Hazel','Iron','Jas','Kestr',
    'Lund','Mor','North','Oak','Pell','Quill','Rav','Stern','Thorn','Umber','Vol','West','Yar',
    'Zell'])[1 + n % 25]
    || (ARRAY['mark','well','ovic','sen','feld','aud','ini','berg','wood','ley','stein','ton',
    'gard','mont','ski','eau','ez','quist','man','croft'])[1 + n / 25 % 20];
CREATE FUNCTION made.person(i bigint) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN made.first(made.any(i, 1, 300)) || ' ' || made.last(made.any(i, 2, 500));
CREATE FUNCTION made.email(i bigint) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN lower(replace(made.person(i), ' ', '.')) || i || '@post' || made.any(i, 3, 40) || '.example';
-- No country has numbers that start with +330 or +440.
CREATE FUNCTION made.phone(i bigint) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN (ARRAY['+330','+440'])[1 + made.any(i, 4, 2)] || lpad(made.any(i, 5, 100000000)::text, 8, '0');
CREATE FUNCTION made.street(i bigint) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN 1 + made.any(i, 6, 240) || ' ' || made.last(made.any(i, 7, 500))
    || (ARRAY[' Street',' Road',' Lane',' Avenue',' Square'])[1 + made.any(i, 8, 5)];
CREATE FUNCTION made.city(i bigint) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN made.last(made.any(i, 9, 500))
    || (ARRAY['',' Harbour',' Vale','-on-Sea'])[1 + made.any(i, 10, 4)];
CREATE FUNCTION made.sentence(n bigint) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN (ARRAY[
    'The parcel came on time but the box was open on one side.',
    'I would like to change the delivery to next week if that is still possible.',
    'The colour is not the one I saw on the page.',
    'Your colleague told me that somebody would call back, and nobody did.',
    'Everything works now, thank you for the quick help.',
    'Please send the invoice again, the first one had the wrong total.',
    'One of the two lamps does not switch on, even with a new bulb.',
    'I returned the item ten days ago and have not seen the money yet.',
    'Is there a cover in the larger size, or will it come back in spring?',
    'The voucher was refused at the last step of the order.',
    'My neighbour took the parcel, so all is well.',
    'Could you tell me which screws belong to the shelf?',
    'The second delivery was left in the rain and the paper is ruined.',
    'I ordered twice by mistake, please cancel the later one.',
    'The handle broke after three weeks of normal use.',
    'We are away in August, please wait with the delivery.'])[1 + n % 16];
CREATE FUNCTION made.moment(i bigint, salt integer) RETURNS timestamptz
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN '2022-01-01 00:00:00+00'::timestamptz + made.any(i, salt, 150000000) * interval '1 second';
`;

const RECIPES: readonly Recipe[] = [
  {
    create: `CREATE UNLOGGED TABLE catalog.countries (code text NOT NULL, name text NOT NULL)
             WITH (autovacuum_enabled = off)`,
    rows: () => 40,
    fill: `INSERT INTO catalog.countries
           SELECT chr(65 + (i / 26)::integer) || chr(65 + (i % 26)::integer), made.last(i) || 'ia'
           FROM generate_series($1::bigint, $2::bigint) i WHERE $3::bigint + $4::bigint > 0`,
    after: [
      'ALTER TABLE catalog.countries SET LOGGED, RESET (autovacuum_enabled)',
      'ALTER TABLE catalog.countries ADD PRIMARY KEY (code)',
    ],
  },
  {
    create: `CREATE UNLOGGED TABLE catalog.products (id integer NOT NULL, title text NOT NULL,
             description text NOT NULL, price numeric(10,2) NOT NULL)
             WITH (autovacuum_enabled = off)`,
    rows: (customers) => productsFor(customers),
    fill: `INSERT INTO catalog.products
           SELECT i, 'Item ' || i, 'Made of ' || (ARRAY['oak','steel','glass','wool','clay'])[1 + i % 5]
               || ', model ' || i || ', delivered in one box with everything it needs to be put up',
             (1 + made.any(i, 11, 40000)) / 100.0
           FROM generate_series($1::bigint, $2::bigint) i WHERE $3::bigint + $4::bigint > 0`,
    after: [
      'ALTER TABLE catalog.products SET LOGGED, RESET (autovacuum_enabled)',
      'ALTER TABLE catalog.products ADD PRIMARY KEY (id)',
    ],
  },
  {
    create: `CREATE UNLOGGED TABLE shop.customers (id bigint NOT NULL, email text NOT NULL,
             full_name text NOT NULL, phone text, born date, company text, country text NOT NULL,
             preferences jsonb NOT NULL, notes text, referred_by bigint,
             created_at timestamptz NOT NULL)
             WITH (autovacuum_enabled = off)`,
    rows: (customers) => customers,
    fill: `INSERT INTO shop.customers
           SELECT i, made.email(i), made.person(i), CASE WHEN made.any(i, 12, 10) < 8 THEN made.phone(i) END,
             '1940-01-01'::date + made.any(i, 13, 23000)::integer,
             CASE WHEN made.any(i, 14, 10) < 2 THEN made.last(made.any(i, 15, 500)) || ' & Partners' END,
             chr(65 + (1 + made.any(i, 16, 40)::integer) / 26) || chr(65 + (1 + made.any(i, 16, 40)::integer) % 26),
             jsonb_build_object('newsletter', made.any(i, 17, 2) = 1, 'language', 'en',
               'contact', jsonb_build_object('email', made.email(i), 'name', made.person(i))),
             CASE WHEN made.any(i, 18, 10) < 1 THEN made.sentence(i) || ' Ask for ' || made.person(i) || '.' END,
             CASE WHEN i > 10 AND made.any(i, 19, 10) < 1 THEN 1 + made.any(i, 20, i - 1) END,
             made.moment(i, 21)
           FROM generate_series($1::bigint, $2::bigint) i WHERE $3::bigint + $4::bigint > 0`,
    after: [
      'ALTER TABLE shop.customers SET LOGGED, RESET (autovacuum_enabled)',
      'ALTER TABLE shop.customers ADD PRIMARY KEY (id)',
      'CREATE UNIQUE INDEX customers_email ON shop.customers (email)',
      'CREATE INDEX customers_referred_by ON shop.customers (referred_by)',
    ],
  },
  {
    create: `CREATE UNLOGGED TABLE shop.addresses (id bigint NOT NULL, customer_id bigint NOT NULL,
             recipient text NOT NULL, street text NOT NULL, city text NOT NULL,
             postcode text NOT NULL, country text NOT NULL)
             WITH (autovacuum_enabled = off)`,
    rows: (customers) => Math.ceil(1.3 * customers),
    // The first ones go to each customer once, so that everybody has an address.
    fill: `INSERT INTO shop.addresses
           SELECT i, who, made.person(who), made.street(i), made.city(i),
             lpad(made.any(i, 22, 100000)::text, 5, '0'),
             chr(65 + (1 + made.any(i, 16, 40)::integer) / 26) || chr(65 + (1 + made.any(i, 16, 40)::integer) % 26)
           FROM (SELECT i, CASE WHEN i <= $3 THEN i ELSE made.customer(i, 23, $3) END AS who
                 FROM generate_series($1::bigint, $2::bigint) i WHERE $4::bigint > 0) a`,
    after: [
      'ALTER TABLE shop.addresses SET LOGGED, RESET (autovacuum_enabled)',
      'ALTER TABLE shop.addresses ADD PRIMARY KEY (id)',
      'CREATE INDEX addresses_customer ON shop.addresses (customer_id)',
    ],
  },
  {
    create: `CREATE UNLOGGED TABLE shop.orders (id bigint NOT NULL, customer_id bigint NOT NULL,
             address_id bigint NOT NULL, status text NOT NULL, total numeric(12,2) NOT NULL,
             gift_note text, placed_at timestamptz NOT NULL)
             WITH (autovacuum_enabled = off)`,
    rows: (customers) => 6 * customers,
    fill: `INSERT INTO shop.orders
           SELECT i, who, who, (ARRAY['paid','sent','delivered','returned'])[1 + made.any(i, 24, 4)],
             made.any(i, 25, 90000) / 100.0,
             CASE WHEN made.any(i, 26, 20) = 0 THEN 'For ' || made.person(i) || ', with love' END,
             '2022-01-01 00:00:00+00'::timestamptz + i * (150000000.0 / (6 * $3)) * interval '1 second'
           FROM (SELECT i, made.customer(i, 27, $3) AS who
                 FROM generate_series($1::bigint, $2::bigint) i WHERE $4::bigint > 0) o`,
    after: [
      'ALTER TABLE shop.orders SET LOGGED, RESET (autovacuum_enabled)',
      'ALTER TABLE shop.orders ADD PRIMARY KEY (id)',
      'CREATE INDEX orders_customer ON shop.orders (customer_id)',
      'CREATE INDEX orders_address ON shop.orders (address_id)',
      'CREATE INDEX orders_placed ON shop.orders (placed_at)',
    ],
  },
  {
    create: `CREATE UNLOGGED TABLE shop.order_lines (order_id bigint NOT NULL, line smallint NOT NULL,
             product_id integer NOT NULL, quantity smallint NOT NULL, price numeric(10,2) NOT NULL)
             WITH (autovacuum_enabled = off)`,
    // Three lines for each order.
    rows: (customers) => 18 * customers,
    fill: `INSERT INTO shop.order_lines
           SELECT 1 + (i - 1) / 3, 1 + (i - 1) % 3, 1 + made.any(i, 28, $4), 1 + made.any(i, 29, 5),
             made.any(i, 30, 40000) / 100.0
           FROM generate_series($1::bigint, $2::bigint) i WHERE $3::bigint > 0`,
    after: [
      'ALTER TABLE shop.order_lines SET LOGGED, RESET (autovacuum_enabled)',
      'ALTER TABLE shop.order_lines ADD PRIMARY KEY (order_id, line)',
      'CREATE INDEX order_lines_product ON shop.order_lines (product_id)',
    ],
  },
  {
    create: `CREATE UNLOGGED TABLE billing.payments (id uuid NOT NULL, order_id bigint NOT NULL,
             payer text NOT NULL, iban text, amount numeric(12,2) NOT NULL,
             paid_at timestamptz NOT NULL)
             WITH (autovacuum_enabled = off)`,
    rows: (customers) => 6 * customers,
    // Its check digits are 00, so no bank has this account.
    fill: `INSERT INTO billing.payments
           SELECT made.uuid(i, 31), i, made.person(made.customer(i, 27, $3)),
             CASE WHEN made.any(i, 32, 2) = 0 THEN 'FR00' || lpad(made.any(i, 33, 1000000000000000)::text, 23, '7') END,
             made.any(i, 25, 90000) / 100.0, made.moment(i, 34)
           FROM generate_series($1::bigint, $2::bigint) i WHERE $4::bigint > 0`,
    after: [
      'ALTER TABLE billing.payments SET LOGGED, RESET (autovacuum_enabled)',
      'ALTER TABLE billing.payments ADD PRIMARY KEY (id)',
      'CREATE INDEX payments_order ON billing.payments (order_id)',
    ],
  },
  {
    create: `CREATE UNLOGGED TABLE support.messages (id bigint NOT NULL, customer_id bigint NOT NULL,
             order_id bigint, sender text NOT NULL, body text NOT NULL, sent_at timestamptz NOT NULL)
             WITH (autovacuum_enabled = off)`,
    rows: (customers) => Math.ceil(1.5 * customers),
    fill: `INSERT INTO support.messages
           SELECT i, who, CASE WHEN made.any(i, 35, 2) = 0 THEN 1 + made.any(i, 36, 6 * $3) END,
             made.person(who),
             'Hello, this is ' || made.person(who) || '. ' || made.sentence(made.any(i, 37, 16)) || ' '
               || made.sentence(made.any(i, 38, 16)) || ' ' || made.sentence(made.any(i, 39, 16))
               || CASE made.any(i, 40, 4) WHEN 0 THEN ' Call me: ' || made.phone(who)
                    WHEN 1 THEN ' Write to ' || made.email(who) ELSE '' END,
             made.moment(i, 41)
           FROM (SELECT i, made.customer(i, 42, $3) AS who
                 FROM generate_series($1::bigint, $2::bigint) i WHERE $4::bigint > 0) m`,
    after: [
      'ALTER TABLE support.messages SET LOGGED, RESET (autovacuum_enabled)',
      'ALTER TABLE support.messages ADD PRIMARY KEY (id)',
      'CREATE INDEX messages_customer ON support.messages (customer_id)',
      'CREATE INDEX messages_order ON support.messages (order_id)',
    ],
  },
  {
    create: `CREATE UNLOGGED TABLE shop.sessions (id uuid NOT NULL, customer_id bigint NOT NULL,
             ip inet NOT NULL, agent text NOT NULL, started_at timestamptz NOT NULL)
             WITH (autovacuum_enabled = off)`,
    rows: (customers) => 3 * customers,
    fill: `INSERT INTO shop.sessions
           SELECT made.uuid(i, 43), made.customer(i, 44, $3),
             '10.0.0.0'::inet + made.any(i, 45, 16777216),
             'Browser/' || made.any(i, 46, 90) || ' (invented; ' || made.any(i, 47, 9) || ')',
             made.moment(i, 48)
           FROM generate_series($1::bigint, $2::bigint) i WHERE $4::bigint > 0`,
    after: [
      'ALTER TABLE shop.sessions SET LOGGED, RESET (autovacuum_enabled)',
      'ALTER TABLE shop.sessions ADD PRIMARY KEY (id)',
      'CREATE INDEX sessions_customer ON shop.sessions (customer_id)',
    ],
  },
  {
    create: `CREATE UNLOGGED TABLE shop.page_views (id bigint NOT NULL, customer_id bigint NOT NULL,
             path text NOT NULL, seconds integer NOT NULL, seen_at timestamptz NOT NULL)
             WITH (autovacuum_enabled = off)`,
    rows: (customers) => 8 * customers,
    fill: `INSERT INTO shop.page_views
           SELECT i, made.customer(i, 49, $3), '/items/' || 1 + made.any(i, 50, $4),
             made.any(i, 51, 600), made.moment(i, 52)
           FROM generate_series($1::bigint, $2::bigint) i`,
    after: [
      'ALTER TABLE shop.page_views SET LOGGED, RESET (autovacuum_enabled)',
      'ALTER TABLE shop.page_views ADD PRIMARY KEY (id)',
      'CREATE INDEX page_views_customer ON shop.page_views (customer_id)',
    ],
  },
];

const LINKS: readonly string[] = [
  'ALTER TABLE shop.customers ADD FOREIGN KEY (country) REFERENCES catalog.countries (code)',
  'ALTER TABLE shop.customers ADD FOREIGN KEY (referred_by) REFERENCES shop.customers (id)',
  'ALTER TABLE shop.addresses ADD FOREIGN KEY (customer_id) REFERENCES shop.customers (id)',
  'ALTER TABLE shop.addresses ADD FOREIGN KEY (country) REFERENCES catalog.countries (code)',
  'ALTER TABLE shop.orders ADD FOREIGN KEY (customer_id) REFERENCES shop.customers (id)',
  'ALTER TABLE shop.orders ADD FOREIGN KEY (address_id) REFERENCES shop.addresses (id)',
  'ALTER TABLE shop.order_lines ADD FOREIGN KEY (order_id) REFERENCES shop.orders (id)',
  'ALTER TABLE shop.order_lines ADD FOREIGN KEY (product_id) REFERENCES catalog.products (id)',
  'ALTER TABLE billing.payments ADD FOREIGN KEY (order_id) REFERENCES shop.orders (id)',
  'ALTER TABLE support.messages ADD FOREIGN KEY (customer_id) REFERENCES shop.customers (id)',
  'ALTER TABLE support.messages ADD FOREIGN KEY (order_id) REFERENCES shop.orders (id)',
  'ALTER TABLE shop.sessions ADD FOREIGN KEY (customer_id) REFERENCES shop.customers (id)',
  'ALTER TABLE shop.page_views ADD FOREIGN KEY (customer_id) REFERENCES shop.customers (id)',
];

const productsFor = (customers: number) => Math.max(100, Math.ceil(customers / 30));
/** Measured: what one customer takes with everything around them, indexes included. */
const BYTES_PER_CUSTOMER = 5_900;
export const customersFor = (gigabytes: number) =>
  Math.ceil((gigabytes * 1024 ** 3) / BYTES_PER_CUSTOMER);

const CHUNK = 250_000;

/** Fills an empty server with the shop, and gives Decoyline's account the right to read it. */
export async function buildReferenceSource(
  adminUrl: string,
  customers: number,
  reader: { name: string; password: string },
  say: (line: string) => void,
): Promise<void> {
  const products = productsFor(customers);
  await withClient(adminUrl, async (client) => {
    await client.query('CREATE SCHEMA catalog; CREATE SCHEMA shop; CREATE SCHEMA billing');
    await client.query('CREATE SCHEMA support');
    await client.query(HELPERS);
    for (const { create } of RECIPES) await client.query(create);
  });
  const chunks = RECIPES.flatMap(({ rows, fill }) => {
    const all = rows(customers);
    return Array.from({ length: Math.ceil(all / CHUNK) }, (_, i) => ({
      text: fill,
      values: [i * CHUNK + 1, Math.min(all, (i + 1) * CHUNK), customers, products],
    }));
  });
  say(`filling ${RECIPES.length} tables for ${customers} customers`);
  await atOnce(
    adminUrl,
    Math.max(2, cpus().length - 2),
    chunks.map((chunk) => [chunk]),
  );
  say('building indexes');
  await atOnce(
    adminUrl,
    4,
    RECIPES.map(({ after }) => after),
  );
  say('checking links');
  // Links of one table can't be added at the same time as others that need the same tables.
  await atOnce(adminUrl, 1, [LINKS]);
  await withClient(adminUrl, async (client) => {
    await client.query('DROP SCHEMA made CASCADE');
    const role = quoteIdent(reader.name);
    await client.query(sql`CREATE ROLE ${role} LOGIN PASSWORD ${literal(reader.password)}`);
    await client.query(sql`GRANT pg_read_all_data TO ${role}`);
    const { rows } = await client.query<{ unlogged: number }>(
      "SELECT count(*)::integer AS unlogged FROM pg_class WHERE relpersistence = 'u'",
    );
    if (rows[0]?.unlogged !== 0) throw new Error('a table of the source is still unlogged');
    await client.query('VACUUM (ANALYZE)');
  });
}

type Statement = string | { text: string; values: unknown[] };

/** Works through the lists over several connections; the statements of one list in order. */
async function atOnce(
  url: string,
  connections: number,
  lists: readonly (readonly Statement[])[],
): Promise<void> {
  const waiting = [...lists];
  await Promise.all(
    Array.from({ length: connections }, () =>
      withClient(url, async (client) => {
        await client.query("SET maintenance_work_mem = '256MB'; SET work_mem = '64MB'");
        for (let list = waiting.shift(); list; list = waiting.shift()) {
          for (const statement of list) await client.query(statement);
        }
      }),
    ),
  );
}
