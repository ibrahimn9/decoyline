<h1 align="center">Decoyline</h1>

<p align="center">
  <strong>Safe, realistic copies of your production PostgreSQL database, for every developer.</strong><br>
  Self-hosted and open source. An alternative to Tonic.ai.
</p>

<p align="center">
  <a href="https://github.com/ibrahimn9/decoyline/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/ibrahimn9/decoyline/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-blue"></a>
  <img alt="PostgreSQL 15 to 19" src="https://img.shields.io/badge/PostgreSQL-15%E2%80%9319-336791">
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="demo/screenshots/copies-dark.png">
  <img alt="The Copies screen: four copies of an invented shop's database, each with its owner, age, rows and a passed leak check." src="demo/screenshots/copies-light.png">
</picture>

Decoyline connects to your production database with an account that can only read. It finds the
personal data, takes a slice of it with every row that belongs together, and replaces names,
emails, cards and free text with fakes that stay consistent across tables. Then it searches the
result for the original values. Only when nothing is found can a developer get a copy, in one
click.

Developers get data real enough to find bugs. No real person's data reaches a laptop, a test
server or a log.

The [case study](https://ibrahimhamdani.dev/projects/decoyline) tells how it was built: the hard
parts, the decisions and the measured results.

## Why

Teams test with production data because invented data misses the bugs that real data has. Copying
production to laptops leaks it. Masking scripts drift as the schema changes, and nobody notices the
new column that holds phone numbers.

[Greenmask](https://github.com/GreenmaskIO/greenmask) already masks and slices well from the
command line. Neosync, an open-source platform, was archived in 2025. Decoyline is the team
platform around the same job:

- **A review of every new column.** A column nobody has decided about is left out of every copy.
  Nothing new slips through.
- **Proof of what was checked.** Every refresh is searched for the originals before anyone can
  connect, and the report says what was searched, what wasn't, and why.
- **One click for a copy,** with an owner, an expiry and its own account, from a web interface or
  the API.
- **Access rules and history:** admins, reviewers and developers, and a record nobody can change.
- **Scheduled refreshes,** so copies don't go stale.

## Quick start

Try it on an invented shop. You need Docker with Compose v2, about 3 GB of free disk for the
images, and ports 4000 and 5433 free.

```sh
git clone https://github.com/ibrahimn9/decoyline.git
cd decoyline/infra/install
./setup.sh
docker compose --profile sample up -d --wait
docker compose logs api | grep -o 'http://localhost:4000/welcome[^"]*'
```

`setup.sh` builds the images, writes `.env` with random passwords, and makes the key pair that
seals database passwords. The first build takes a few minutes. The last command prints a link.
Then, in the browser:

1. **Open the link.** Say who you are and choose a password. You are the first admin.
2. **Connect the sample.** Name `shop`, host `sample`, port `5432`, database `shop`, user
   `decoyline_reader`, password `reader_only`, TLS **No encryption, for a private network only**.
   Decoyline checks that the account can only read, then reads the structure.
3. **Decide about the columns.** Every column starts as *Needs review*. Under
   **Decide together**, open each group, tick **All of them**, and press its button: **Mask**,
   **Keep** or **Leave out**. Then do the few that are left one by one: **Mask it** takes the
   proposed fake.
4. **Choose a slice.** Start from `crm.customers`, keep 10%, and press **Save and count the rows**. It says
   the refresh would stop, and why: with the sample, `crm.attachments.subject_type` has a check
   that a blank would break, and `sales.countries.code` has too few rows for unique fakes. On
   **Columns**, open each one, choose **Keep it** and give the reason: they are short codes that
   say nothing about a person.
5. **Start the first refresh** on the **Copies** screen. It copies the slice, masks it and
   searches it for original values. **Proof** shows what the check found.
6. **Get a fresh copy.** The screen shows its `psql` command, with the password, once. Paste it
   in a terminal: the slice is there, masked as you decided.

To stop: `docker compose --profile sample down`. To remove everything, data and key included:
`docker compose --profile sample --profile setup down --volumes`.

Prefer to look first? `pnpm demo:up` starts a filled demo on port 4300 (see
[Development](#development)).

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="demo/screenshots/columns-dark.png">
  <img alt="The Columns screen: three new columns need a decision; masked columns show the fake that copies will hold." src="demo/screenshots/columns-light.png">
</picture>

```
production (read-only)          Decoyline worker                   copies server
─────────────────────           ────────────────                   ─────────────
one snapshot  ───────────────▶  choose rows: root share,
  REPEATABLE READ READ ONLY       follow every link
                                stream rows, mask in memory  ───▶  master database
                                                                    foreign keys validated
                                leak check: search the master ◀──   by PostgreSQL
                                for fingerprints of originals
                                release ─────────────────────────▶  copies, cloned from the
                                                                    master in seconds
```

1. **Read.** The worker connects with an account that can only read, in read-only transactions,
   with limits on connections and query time. It refuses to start if the account can write. All
   reads of a refresh share one snapshot, so the slice is consistent.
2. **Classify.** Column names, types and a sample of values suggest what each column holds:
   email, name, card, free text, JSON with personal fields. Detection runs locally. A person marks
   each column Masked, Kept or Left out. Anything unreviewed is left out.
3. **Slice.** From a root table and a share, such as 10% of customers, the worker follows foreign
   keys and links you add by hand: cycles, self-references, composite keys and partitioned tables
   included. A plan counts the rows before anything is copied.
4. **Mask.** Fakes come from a keyed function (HMAC-SHA-256), so the same original gives the same
   fake in every table and every refresh, and keys stay joined. Unique columns stay unique. JSON
   fields and free text are masked too. If a value can't be masked, the refresh fails. It never
   falls back to the original.
5. **Build a master.** Masked rows stream into a master database on the copies server. Original
   values exist only in the worker's memory: no temporary file, queue or cache holds them.
   PostgreSQL validates every foreign key.
6. **Check.** The worker remembers fingerprints of the originals and searches the whole master for
   them, plus familiar patterns such as card numbers and IBANs in kept columns. A failed check
   keeps the refresh closed.
7. **Copy.** Each copy is a clone of the released master, with its own account, an owner and an
   expiry. Expired copies are deleted.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="demo/screenshots/proof-dark.png">
  <img alt="The Proof screen: no original value found, with what was searched for and what was left out." src="demo/screenshots/proof-light.png">
</picture>

A passed check means **No original value found**. It doesn't make the data anonymous, and it is no
proof of legal compliance. Treat every copy as private.

## Measured results

On the development laptop (8 cores, 15 GB of memory), with an invented 20 GB shop of 163 million
rows on PostgreSQL 18, and everything running on the same machine. Full numbers and method are in
[`reports/`](reports).

| | Target | Measured |
|---|---|---|
| Refresh of an 11.5% slice: 19,671,598 rows | under 20 min | **14.4 min** |
| Copy of a 1.0 GB master | under 30 s | **10.0 s** |
| Worker memory | under 1 GB plus the chosen keys | 1,478 MB at most, of which keys 485 MB |
| Plan of the same slice | under 2 min | **3.3 min: not met** |
| Screens with 2,099 columns, 95th percentile | under 300 ms | 92 to 227 ms |
| Leak check at 20 GB | | passed: 13.9 million originals searched for, none found |
| Writes to the source during a refresh | none | 0 rows written, 0 objects added |

- [Correctness](reports/correctness.md): the tests behind each correctness and reliability
  requirement, all passed, with coverage. Slicing has 99.1% line coverage, masking 94.8%,
  detection 100%.
- [Leak check](reports/leak.md): the whole pipeline against a source full of canaries, unique
  invented values in every column type, JSON, arrays, comments, defaults and enum labels. The
  worker is killed at 11 points of a refresh. Copies, logs, files, metrics, our own database and
  every API answer are searched.
- [Load](reports/load.md) and [screens](reports/screens.md).

## Install for real

`infra/install` is the install for one machine, and the quick start above is its first run. For a
team:

- **Production access.** Create a read-only account on a replica if you have one. The
  **Connect a database** screen shows the SQL. Passwords are sealed with the worker's public key
  and never shown again.
- **Settings.** `.env` holds everything: passwords, `PUBLIC_URL`, the copies server's port and
  disk size (`COPIES_DISK_GB`), and its PostgreSQL image, which must have the major version of your
  production database.
- **TLS.** `docker compose --profile tls up -d` puts Caddy in front of the api with a Let's Encrypt
  certificate. Set `DOMAIN` and `PUBLIC_URL=https://your.domain` in `.env`.
- **Copies server.** Developers connect to it on `COPIES_PUBLIC_PORT`, bound to 127.0.0.1 unless
  you set `COPIES_BIND`. Copy accounts can't read files or run programs. Block the server's
  outgoing traffic with your firewall: Compose can't publish a port and also remove the route out.
- **Backups.** Back up Decoyline's own database and the `decoyline_keys` volume, apart from each
  other. Copies and masters can always be made again.

  ```sh
  docker compose exec -T meta pg_dump -U postgres -Fc decoyline > decoyline.dump
  docker run --rm -v decoyline_keys:/keys:ro -v "$PWD":/out postgres:18.7-alpine \
    tar czf /out/keys.tgz -C /keys .
  ```

  Losing our database loses rules and history, never production data. Losing the key means
  typing source passwords again, and fakes change.
- **Released images.** To pull the images of a release instead of building them, set these three
  in your shell before `./setup.sh`, then add them to `.env`:

  ```sh
  export DECOYLINE_API_IMAGE=ghcr.io/ibrahimn9/decoyline-api:0.1.0
  export DECOYLINE_WORKER_IMAGE=ghcr.io/ibrahimn9/decoyline-worker:0.1.0
  export DECOYLINE_PULL=always
  ```

- **Upgrades.** `git pull`, then `docker compose up -d --wait`, which builds the new images. With
  released images, change their version in `.env` instead. Migrations run once, under a lock, and
  keep every decision.
- **Monitoring.** The api and the worker serve `/healthz`, `/readyz` and Prometheus metrics on
  port 9464, without data values in labels. Suggested alerts are in `infra/prometheus`.

## Limits

Version 1 is PostgreSQL only, self-hosted only, with no live masking proxy and no promise of legal
compliance. These are known and not fixed yet:

**Not built yet:** a command-line tool for copies, sign-in with OpenID Connect, export and import
of rules as a file, webhook alerts, copies that share disk blocks, and a French interface. A copy
that ends within a day says so on screen, but no message is sent.

**Speed and size**

- A plan of a 20 GB slice takes 3.3 minutes, against a target of 2.
- Loading uses one processor core, and indexes and keys are built one statement at a time.
- Worker memory without the chosen keys came to 993 MB at 20 GB, close to its 1 GB target.
- Developers can fill the copies server's disk by writing to their copies. There is a metric and
  an alert, but nothing stops it.

**Masking and slicing**

- Two originals that differ only by case or spaces get the same fake. In a unique column that
  tells them apart, the refresh fails, and the plan doesn't warn about it yet.
- An id inside JSON doesn't follow the same id in a column: links are only known between columns.
- A key of type `smallint` or `numeric` that other tables point at can only be kept.
- A JSON field that fewer than one object in five has is left out until its path is reviewed.
  **Proof** counts them.
- A check over several columns, a unique key with `NULLS NOT DISTINCT`, an exclusion constraint or
  `WITHOUT OVERLAPS` on masked dates can fail once links are emptied or dates masked. The plan
  doesn't warn about these.
- A date of birth can move up to 90 days into the future.
- A new link column that can't be empty stops refreshes until someone decides about it. An added
  link can't join a text column to a number column.
- Objects only a superuser can create are left out. Enum labels waiting for review are renamed.
- Nested domains with `NOT NULL` aren't relaxed for left-out columns.
- A new masking key asks about kept definitions again, and chooses other rows.

**Leak check**

- It can't recognise personal data that nobody marked and that has no familiar shape. Detection
  has only been tried on invented databases: a name alone in a definition, or under a meaningless
  column name, isn't recognised.
- Originals under 4 characters are masked but not searched for, because they would match by
  chance. Number columns and numbers in JSON aren't searched. Names found in definitions are notes
  only.
- A kept template that also appears in masked free text is reported as an original.
- Its rate of chance matches was measured at 20 GB only.

**Operations**

- Only one api process may run, and sign-in limits start again when it restarts.
- Enabling a person again doesn't reopen their copies.
- A restart of Decoyline's own database ends a running refresh; it can be started again. A read or
  a plan fails if a source table stays locked for more than 5 seconds.
- A waiting refresh or copy doesn't show its place in the queue. **Proof** lists the last 50
  refreshes; older ones are in the history.

**Tests**

- Browser tests run in Chromium only. The OpenAPI file was checked by our own tests, not by an
  independent validator.
- Three tests failed once each in a busy parallel run and passed in every run since: the two
  worker crash tests and the full-disk test. The cause isn't known.

## Development

```sh
nvm use && corepack enable && pnpm install
pnpm build
pnpm demo:up            # the real product with an invented shop, on http://localhost:4300
pnpm demo:screenshots   # every screen in light and dark, into demo/screenshots
pnpm demo:down          # removes the demo, its volumes and images
pnpm ci:local           # every check CI runs, in the same order
```

TypeScript on Node.js: NestJS on Fastify for the api, graphile-worker for jobs, React for the
interface, and PostgreSQL for everything Decoyline keeps. Database code is tested against real
PostgreSQL 15 to 19 in containers. [CONTRIBUTING.md](CONTRIBUTING.md) has the layout, the checks
and the rules for a change. Found a leak? Please follow [SECURITY.md](SECURITY.md), not the issue
tracker.

## Licence

[MIT](LICENSE). The fonts, Hepta Slab and Atkinson Hyperlegible, keep their own
[SIL Open Font Licence](apps/web/assets/licenses).
