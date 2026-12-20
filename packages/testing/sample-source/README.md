# The sample source

An invented company's database that stands in for production, in tests and in the dev stack.
Everything in it is made up. PostgreSQL runs these scripts itself when the container is created;
our code never writes to a source.

| Script | Holds |
|---|---|
| `10-shop.sql` | The company: customers, orders, loops, composite keys, partitions |
| `20-types.sql` | One column for each supported type, and arrays |
| `30-objects.sql` | Every other kind of object: functions, views, policies, servers, comments… |
| `40-newer-versions.sql` | What only exists from PostgreSQL 18 |
| `90-reader.sh` | The read-only account, as the setup screen suggests (LLD 2 §1) |

**Canaries.** Each place that can hold a secret holds its own known value, listed in
[`src/canaries.ts`](../src/canaries.ts). A test checks that each one is where the list says, so a
value added here and not there fails the build.
