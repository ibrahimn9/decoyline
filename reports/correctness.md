# Correctness and reliability

Made by `pnpm report:correctness` on 2026-12-22, with PostgreSQL 18 in containers on the development laptop. Every test below ran in this run; none is assumed from an earlier one. All of them passed.

The integration tests build real masters and copies, and PostgreSQL validates every foreign key in them. `pnpm test:integration:all` runs them on PostgreSQL 15 to 19; this report uses 18 only.

## At the reference size

One refresh of the invented 20 GB source (see [load.md](load.md)) chose 19,671,598 rows. PostgreSQL validated every foreign key of the master while building it, and the leak check read 19,671,598 rows: the same count. The refresh was released.


## What each requirement rests on

### NFR-COR-01: All foreign keys in a master are created and validated by PostgreSQL, not only by us.

**5 of 5 tests passed.**

- passed: random databases on PostgreSQL 18 slice into copies PostgreSQL accepts, the same in any order (NFR-COR-01) (`packages/engine/test/slice-random.int.test.ts`)
- passed: a plan of the sample shop on PostgreSQL 18 can be built into a copy without a broken link (NFR-COR-01) (`packages/engine/test/plan.int.test.ts`)
- passed: a masked copy of the sample source on PostgreSQL 18 has only valid links and no repeated key (FR-MSK-03, FR-MSK-04) (`packages/engine/test/mask-copy.int.test.ts`)
- passed: a refresh of the sample source on PostgreSQL 18 makes a master without a canary, with every row and link (NFR-SAF-01) (`packages/engine/test/refresh.int.test.ts`)
- passed: choosing rows never leaves a link that points nowhere (`packages/engine/test/slice-walk.test.ts`)

### NFR-COR-02: Same snapshot, rules and key give identical data.

**7 of 7 tests passed.**

- passed: a masked copy of the sample source on PostgreSQL 18 is the same again with the same key, and all new with another (NFR-COR-02, FR-MSK-09) (`packages/engine/test/mask-copy.int.test.ts`)
- passed: a plan of the sample shop on PostgreSQL 18 is the same every time, and grows with the share (FR-SLC-09, BR-25) (`packages/engine/test/plan.int.test.ts`)
- passed: choosing rows keeps exactly the rows that some path leads to, in any order of work (`packages/engine/test/slice-walk.test.ts`)
- passed: choosing rows keeps rows in the same order and counts the same, however long each answer takes (`packages/engine/test/slice-walk.test.ts`)
- passed: questions asked side by side count in the order they were asked, also new ones asked on the way (`packages/engine/test/slice-ordered.test.ts`)
- passed: questions asked side by side stop the others at the first failure, and end their answers (`packages/engine/test/slice-ordered.test.ts`)
- passed: questions asked side by side let a question that fails fail the whole work (`packages/engine/test/slice-ordered.test.ts`)

### NFR-COR-03: Row counts read, kept and loaded agree for every table.

**1 of 1 tests passed.**

- passed: a refresh of the sample source on PostgreSQL 18 makes a master without a canary, with every row and link (NFR-SAF-01) (`packages/engine/test/refresh.int.test.ts`)

### NFR-COR-04: Remapping matches the published NIST samples in CI.

**14 of 14 tests passed.**

- passed: FF1 (ADR-006, NFR-COR-04) the library we compare with matches NIST: 32, radix 10,  (`packages/engine/test/mask-ff1.test.ts`)
- passed: FF1 (ADR-006, NFR-COR-04) the library we compare with matches NIST: 32, radix 10, 39383736353433323130 (`packages/engine/test/mask-ff1.test.ts`)
- passed: FF1 (ADR-006, NFR-COR-04) the library we compare with matches NIST: 32, radix 36, 3737373770717273373737 (`packages/engine/test/mask-ff1.test.ts`)
- passed: FF1 (ADR-006, NFR-COR-04) the library we compare with matches NIST: 48, radix 10,  (`packages/engine/test/mask-ff1.test.ts`)
- passed: FF1 (ADR-006, NFR-COR-04) the library we compare with matches NIST: 48, radix 10, 39383736353433323130 (`packages/engine/test/mask-ff1.test.ts`)
- passed: FF1 (ADR-006, NFR-COR-04) the library we compare with matches NIST: 48, radix 36, 3737373770717273373737 (`packages/engine/test/mask-ff1.test.ts`)
- passed: FF1 (ADR-006, NFR-COR-04) the library we compare with matches NIST: 64, radix 10,  (`packages/engine/test/mask-ff1.test.ts`)
- passed: FF1 (ADR-006, NFR-COR-04) the library we compare with matches NIST: 64, radix 10, 39383736353433323130 (`packages/engine/test/mask-ff1.test.ts`)
- passed: FF1 (ADR-006, NFR-COR-04) the library we compare with matches NIST: 64, radix 36, 3737373770717273373737 (`packages/engine/test/mask-ff1.test.ts`)
- passed: FF1 (ADR-006, NFR-COR-04) remaps numbers of 30 bits like the library (`packages/engine/test/mask-ff1.test.ts`)
- passed: FF1 (ADR-006, NFR-COR-04) remaps numbers of 52 bits like the library (`packages/engine/test/mask-ff1.test.ts`)
- passed: FF1 (ADR-006, NFR-COR-04) remaps UUIDs like the library, and keeps their version and variant (`packages/engine/test/mask-ff1.test.ts`)
- passed: FF1 (ADR-006, NFR-COR-04) refuses a number outside its range, without saying which (`packages/engine/test/mask-ff1.test.ts`)
- passed: FF1 (ADR-006, NFR-COR-04) gives no duplicate in 10 million keys (`packages/engine/test/mask-ff1.test.ts`)

### M3: Slicing is correct on cycles, self-references, composite keys and partitioned tables.

**9 of 9 tests passed.**

- passed: random databases on PostgreSQL 18 slice into copies PostgreSQL accepts, the same in any order (NFR-COR-01) (`packages/engine/test/slice-random.int.test.ts`)
- passed: a plan of the sample shop on PostgreSQL 18 follows links that depend on another column (FR-SLC-05) (`packages/engine/test/plan.int.test.ts`)
- passed: slices of difficult structures on PostgreSQL 18 does not let overlapping loops explode (LLD 3 §7, prototype 4) (`packages/engine/test/plan.int.test.ts`)
- passed: slices of difficult structures on PostgreSQL 18 finds rows without a primary key, and what they need (ADR-020) (`packages/engine/test/plan.int.test.ts`)
- passed: choosing rows takes the product of an order line, not its other lines (`packages/engine/test/slice-walk.test.ts`)
- passed: choosing rows scans again when a table without an index points to itself (`packages/engine/test/slice-walk.test.ts`)
- passed: unusual structures on PostgreSQL 18 gives a link of one partition to the whole table (`packages/engine/test/read-odd-structures.int.test.ts`)
- passed: links and numbers of a master on PostgreSQL 18 empties exactly the links that point outside the slice (BR-22) (`packages/engine/test/refresh-links.int.test.ts`)
- passed: links and numbers of a master on PostgreSQL 18 copies the rows of a source with structures that can’t all be copied (`packages/engine/test/refresh-links.int.test.ts`)

### NFR-REL-01: Killing the worker at any step leaves no open copy and no orphan database after restart.

**3 of 3 tests passed.**

- passed: a worker that dies leaves no open master, and the last one still works (NFR-REL-02) (`apps/worker/test/refresh.int.test.ts`)
- passed: a worker that dies doesn’t block the source for the next worker (`apps/worker/test/refresh.int.test.ts`)
- passed: a refresh of the sample source on PostgreSQL 18 leaves nothing behind when it stops, whatever the step (FR-REF-06) (`packages/engine/test/refresh.int.test.ts`)

### NFR-REL-02: Jobs are safe to run twice.

**4 of 4 tests passed.**

- passed: making a plan as a job (M3) starts again after the worker was stopped in the middle (NFR-REL-02) (`apps/worker/test/make-plan.int.test.ts`)
- passed: a refresh as a job (LLD 5 §1) lets only one worker run (`apps/worker/test/refresh.int.test.ts`)
- passed: a worker that dies doesn’t block the source for the next worker (`apps/worker/test/refresh.int.test.ts`)
- passed: copies on PostgreSQL 18 (LLD 5 §3) are finished by the next worker when one is killed (NFR-REL-02) (`apps/worker/test/copies.int.test.ts`)

### NFR-REL-03: A full disk stops a refresh cleanly and doesn’t damage existing copies.

**2 of 2 tests passed.**

- passed: a refresh that needs more than the disk has (NFR-REL-03) doesn’t start to copy what can’t fit (`apps/worker/test/full-disk.int.test.ts`)
- passed: a refresh that needs more than the disk has (NFR-REL-03) stops when a developer fills the disk meanwhile, and harms nothing (`apps/worker/test/full-disk.int.test.ts`)

## Test coverage of the logic (NFR-QLT-01)

The target is at least 90% of slicing, masking and detection. Measured with the unit tests only, by V8.

| Logic | Folder | Files | Lines | Branches | Functions |
|---|---|---|---|---|---|
| slicing | `packages/engine/src/slice` | 5 | 99.1% (536 of 541) | 86.4% (305 of 353) | 98.3% (169 of 172) |
| masking | `packages/engine/src/mask` | 16 | 94.8% (801 of 845) | 82.3% (666 of 809) | 94.4% (204 of 216) |
| detection | `packages/engine/src/detect` | 7 | 100.0% (297 of 297) | 97.1% (299 of 308) | 98.9% (88 of 89) |

Lines count as covered when a test ran them, which shows where tests are missing, not that the code is right. The integration tests run the same code again against PostgreSQL and are not counted here.
