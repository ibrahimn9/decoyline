# Load and time

Made by `pnpm report:load` from the runs of `pnpm load:measure` stored in `reports/data`, the reference run on 2026-12-22. Every number here was measured; where there is none, it says "not measured".

## The setup

- **Machine:** the development laptop, 8 processors and 15 GB of memory, Node.js v26.15.0. The source, our database, the copies server, the api and the worker all ran on it at once, with a browser and an editor open.
- **Source:** an invented online shop of 20.4 GB and 163,177,776 rows, 3,639,803 customers, PostgreSQL 18.7. Every value is computed from a row number, so the same size gives the same data, and nobody in it exists. Ten tables in four schemas, a customer who refers another, an order line with a two-column key, uuid keys, and messages of which half point at an order of some other customer, which makes slices grow.
- **Product:** the real api and worker, built, through the HTTP api, with 4 connections to the source and every column decided as a person would.
- PostgreSQL of the source ran in a container with 3 GB of memory. The disk cache was what the run left it.

## Against the targets

The targets are those of requirements/03, for this setup.

| | Target | Measured | |
|---|---|---|---|
| NFR-PERF-01 | refresh under 20 min | 14.4 min for 19,671,598 rows | met |
| NFR-PERF-02 | copy of a 1 GB master under 30 s | 10.0 s for a master of 1.0 GB | met |
| NFR-PERF-03 | worker under 1 GB, plus the budget of chosen keys | at most 1,478 MB in any step, of which the chosen keys held 485 MB: 993 MB without them | met |
| NFR-PERF-04 | screens under 300 ms (p95) with 2,000 columns | see [screens.md](screens.md) | see there |
| NFR-PERF-05 | plan under 2 min | 3.3 min for 19,654,308 rows | **not met** |

## Where the time of the refresh went

| Step | Time | Worker processor time | Most worker memory |
|---|---|---|---|
| read the structure | 1 s | 0 s | 512 MB |
| connect | 0 s | 0 s | 0 MB |
| choose | 214 s | 65 s | 1,478 MB |
| structure | 1 s | 0 s | 1,003 MB |
| create | 0 s | 0 s | 0 MB |
| load | 485 s | 330 s | 1,095 MB |
| build | 53 s | 0 s | 970 MB |
| check | 112 s | 121 s | 1,006 MB |
| release | 0 s | 0 s | 972 MB |
| **all** | **867 s** | **517 s** | |

The worker is one Node.js process. Processor time above the step's time would mean more than one core; below it, the worker waited for PostgreSQL.

Where the source spent its time, the slowest kinds of query first:

| Seconds | Calls | Query |
|---|---|---|
| 397 | 616 | `SELECT c."id"::text, c."id", c."order_id", c."payer", c."iban", c."amount", c."paid_at" FROM ONLY "billing"."payments" AS c WHERE c."id" OPERATOR("pg_catalog".=…` |
| 284 | 885 | `SELECT c."id"::text, c."id", c."customer_id", c."address_id", c."status", c."total", c."gift_note", c."placed_at" FROM ONLY "shop"."orders" AS c WHERE c."id" OP…` |
| 242 | 821 | `SELECT c."id"::text, c."id", c."customer_id", c."path", c."seconds", c."seen_at" FROM ONLY "shop"."page_views" AS c WHERE c."id" OPERATOR("pg_catalog".=) ANY ($…` |
| 144 | 1,843 | `SELECT c."order_id", c."line", c."product_id", c."quantity", c."price" FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS k(k0, k1, n) JOIN ONLY "shop"."ord…` |
| 94 | 170 | `SELECT c."id"::text, c."id", c."email", c."full_name", c."phone", c."born", c."company", c."country", c."preferences", c."notes", c."referred_by", c."created_at…` |
| 60 | 310 | `SELECT c."id"::text, c."id", c."customer_id", c."ip", c."agent", c."started_at" FROM ONLY "shop"."sessions" AS c WHERE c."id" OPERATOR("pg_catalog".=) ANY ($1::…` |
| 59 | 62 | `SELECT DISTINCT c."customer_id"::text FROM ONLY "shop"."orders" AS c WHERE c."id" OPERATOR("pg_catalog".=) ANY ($1::text[]::bigint[]) AND c."customer_id" IS NOT…` |
| 51 | 156 | `SELECT c."id"::text, c."id", c."customer_id", c."order_id", c."sender", c."body", c."sent_at" FROM ONLY "support"."messages" AS c WHERE c."id" OPERATOR("pg_cata…` |

## Copies

Each copy is `CREATE DATABASE … TEMPLATE` of the released master on the copies server, with `STRATEGY wal_log`, timed from the request in the api until the copy is ready. The disk is ext4 on NVMe, and the copies server writes with `fsync` on.

| Refresh | Master | Copy |
|---|---|---|
| 4.6%, 7,957,832 rows | 1.0 GB | 10.0 s |
| 11.5%, 19,671,598 rows | 2.5 GB | 61.3 s |

## What limits each step

- **Before M8** the walk asked one question at a time, over one connection. On this source, at a share of 13%, it was still choosing rows after about 30 minutes, with 5,829 queries, when it was stopped. Since M8 it asks over 4 connections that share one snapshot (LLD 3 §3).
- **Choosing** took 214 s, with 65 s of the worker's processor time. The rest is the source reading pages from the disk, with 3 GB of memory for 20 GB of data, and moments when neither side is busy. Answers count in the order they were asked, so a long answer can hold up the next questions; how much of the idle time comes from that wasn't measured. This is why NFR-PERF-05 isn't met.
- **Loading** took 485 s, and the worker was busy for 330 s of them, on one core: masking, collecting fingerprints for the leak check, and reading the text PostgreSQL sends. That core is the limit of this step. ADR-002 plans worker threads for it; they aren't built.
- **Memory** is what the operating system counts for the worker, garbage not yet collected included. The worker logs what the chosen keys hold: 485 MB here. A refresh that follows another starts with what the one before left.

## What the source saw

Watched from outside, by PostgreSQL itself (`pg_stat_activity`, `pg_stat_statements`, `pg_stat_database`), not by our code.

| Run | Most connections at once (NFR-PRD-02: 4) | Queries | Longest query (limit 10 min, NFR-PRD-04) | Longest transaction (NFR-PRD-03: 60 min) | Rows written in the source (NFR-PRD-01) | Objects added or removed (NFR-PRD-05) | Temporary files |
|---|---|---|---|---|---|---|---|
| refresh of 4.6% | 4 | 3,626 | 3.0 s | 6.5 min | 0 | 0 | 0 MB |
| refresh of 11.5% | 4 | 7,835 | 18.9 s | 11.7 min | 0 | 0 | 0 MB |
| plan of 11.5% | 4 | 2,385 | 9.8 s | 3.3 min | 0 | 0 | 0 MB |

Every session sets `default_transaction_read_only`, and the account has only `pg_read_all_data`: PostgreSQL itself refuses any write. The plan warns about links without an index (NFR-PRD-04); this source has an index on every link.
