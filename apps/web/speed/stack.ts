// The product beside an invented source with 100 tables of 20 columns: `node speed/stack.ts <port>`.
// It writes what the measurement needs to speed/.stack/state.json.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  startCopiesServer,
  startDecoyline,
  startPostgres,
  urlFor,
  withClient,
} from '@decoyline/testing';

const TABLES = 100;
const ROWS = 30;
/** Twenty columns in each table: some personal, most not. */
const COLUMNS = [
  'email text',
  'full_name text',
  'phone text',
  'city text',
  'notes text',
  'status text',
  'amount numeric(10,2)',
  'quantity integer',
  'created_at timestamptz',
  'updated_at timestamptz',
  'code text',
  'flag boolean',
  'born date',
  'settings jsonb',
  'ip inet',
  'title text',
  'country text',
  'reference text',
  'score integer',
];

/** Written once: every table gets the same columns and invented rows. */
const MAKE_TABLES = `
CREATE FUNCTION pg_temp.make_tables(tables integer, how_many integer, columns text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  FOR i IN 0 .. tables - 1 LOOP
    EXECUTE format('CREATE TABLE %I (id integer PRIMARY KEY%s, %s)', 't' || i,
      CASE WHEN i = 0 THEN '' ELSE format(', parent_id integer REFERENCES %I (id)', 't' || ((i - 1) / 3)) END,
      columns);
    EXECUTE format($q$INSERT INTO %I
      SELECT n%s, 'person' || n || '@post.example', 'Ann Example' || n,
             '+330' || lpad(n::text, 8, '0'), 'Oakvale', 'Invented note ' || n, 'open', n * 1.5,
             n, now(), now(), 'C' || n, mod(n, 2) = 0, '1980-01-01'::date + n,
             jsonb_build_object('theme', 'dark'), '10.0.0.1'::inet + n, 'Title ' || n, 'AA',
             'R-' || n, n
      FROM generate_series(1, $1) n$q$, 't' || i, CASE WHEN i = 0 THEN '' ELSE ', 1 + n % 10' END)
      USING how_many;
  END LOOP;
END
$$`;

const folder = fileURLToPath(new URL('.stack/', import.meta.url));
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder);

const server = await startPostgres({ database: 'wide' });
await withClient(server.adminUrl, async (client) => {
  // Each table belongs to one before it, so that the slice is a tree.
  await client.query(MAKE_TABLES);
  await client.query('SELECT pg_temp.make_tables($1, $2, $3)', [TABLES, ROWS, COLUMNS.join(', ')]);
  await client.query("CREATE ROLE decoyline_reader LOGIN PASSWORD 'reader_test'");
  await client.query('GRANT pg_read_all_data TO decoyline_reader');
  await client.query('ANALYZE');
});
const source = {
  ...server,
  readerUrl: urlFor(server.adminUrl, { user: 'decoyline_reader', password: 'reader_test' }),
};
const running = await startDecoyline(
  Number(process.argv[2] ?? 5186),
  fileURLToPath(new URL('../dist/', import.meta.url)),
  { source, copies: await startCopiesServer() },
);
writeFileSync(
  `${folder}state.json`,
  JSON.stringify({
    url: running.url,
    welcomeLink: running.welcomeLink,
    readerUrl: source.readerUrl,
  }),
);
process.stdout.write(`${running.url} is ready\n`);

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  void running.stop().then(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
setInterval(() => undefined, 60_000);
