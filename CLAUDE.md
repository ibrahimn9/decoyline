# CLAUDE.md: rules for working on Decoyline

## 1. What we are building

Decoyline is a self-hosted, open-source platform that gives developers **safe, realistic copies of their production database**. It is an open-source alternative to Tonic.ai.

It does four things:

1. Connects to a production PostgreSQL database, read-only, and finds the personal data.
2. Takes a slice, such as 2% of customers, with every row that belongs to them.
3. Replaces personal data with realistic fakes that stay consistent across tables.
4. Gives each developer a fresh copy in one click, after a leak check.

**Objective.** Developers get data real enough to find bugs, and no real person's data reaches a laptop, a test server or a log.

**Our place.** Greenmask already does masking and slicing well from the command line. Neosync, the open-source platform, was archived in August 2025. We build the *team platform*: web interface, review of new columns, scheduled refreshes, access rules and proof of what was checked.

**The goals, in order:**

1. **Safe:** original personal data never leaves production.
2. **Correct:** a copy restores cleanly, with no broken link between tables.
3. **Useful:** a real team can install it and get a first copy without help.
4. **Presentable:** portfolio-grade, company-grade work, with every public claim backed by the code.

It is built by one person, Ibrahim Hamdani (they/them). You help them design it, then build it, one small verified step at a time.

**Not in version 1:** databases other than PostgreSQL, a hosted service, live proxy masking, or any promise of legal compliance. The full list is in `planning/01-scope.md`.

## 2. Sources of truth

Order of authority (higher wins):

1. Ibrahim's instructions in the current session.
2. `system-design/01-architecture/adr/`: decisions and their reasons.
3. `system-design/03-lld/`: schemas, algorithms, API contract.
4. `system-design/04-technical-specification/`: stack, layout, conventions, testing, CI.
5. `system-design/02-hld/` and `01-architecture/architecture-overview.md`.
6. `requirements/`: what must be true.
7. `planning/`: scope, schedule, budget.

The safety rules in §6 stand above every document except Ibrahim's explicit decision, recorded in an ADR.

**The design is approved** (2026-12-20): ADR-001 to ADR-027 are *Accepted*. A later ADR marked *Proposed* is not approved yet. If a document is missing something you need, don't guess and don't code around it: write the proposal and ask Ibrahim.

| You are working on | Read first |
|---|---|
| What is in or out of v1 | `planning/01-scope.md` |
| Users, rules, vocabulary | `requirements/01`, `requirements/04` |
| Our own database | LLD `01-metadata-schema.md` |
| Finding personal data, column states | LLD `02-discovery-and-classification.md` |
| Choosing rows, following links, cycles | LLD `03-subsetting-engine.md` |
| Fakes, consistency, keys | LLD `04-masking-engine.md` |
| Snapshot, transfer, restore, leak check, expiry | LLD `05-copy-pipeline.md` |
| HTTP endpoints, errors | LLD `06-api-specification.md` |
| Any screen, label, logo or colour | `system-design/05-ui-ux/` (all five documents, `assets/tokens.css`, `assets/styleboard.html`) |

Design folders stay where they are. Don't create a `docs/` copy of them.

## 3. Roadmap and gates

### Phase A: design (done)

Ibrahim approved all documents on 2026-12-20, with the recommended answers to Q1–Q5 in `requirements/05`. The screens that were missing were written as blueprints just before M7. The name was checked on 2026-12-22 (Q5): Ibrahim keeps "Decoyline".

### Phase B: build (we are here)

Weeks are in `planning/04-resource-allocation.md`.

| # | Done when |
|---|---|
| M1 | Repository, dev stack, sample source database, migrations, checks and CI pass locally |
| M2 | Connect read-only, read the schema, classify columns, block everything unreviewed |
| M3 | Slicing is correct on cycles, self-references, composite keys and partitioned tables |
| M4 | Masking is consistent, unique where needed, and covers JSON and free text |
| M5 | Full pipeline: snapshot, slice, mask, restore, leak check, release, expiry; survives a crash at every step |
| M6 | API, users, roles, history; schedules |
| M7 | Interface screens match the blueprints |
| M8 | Correctness, leak and load reports with measured numbers |
| M9 | Presentation and release (§9) |

**Gate:** when a milestone or design group is done, stop. Write the progress note (§8), report what was done, measured and left open, and wait for Ibrahim's go-ahead.

## 4. How to work: the loop for every step

A step is one reviewable unit, about 30 minutes to 2 hours of work.

1. **Pick** it. Say in one or two lines what you will build and which documents and requirement IDs it covers.
2. **Read** those sections. Copy schemas and algorithms from the LLD, not from memory.
3. **Test first** for pure logic: slicing, masking, classification.
4. **Implement** the smallest thing that meets the step.
5. **Verify** with format, lint, typecheck and tests. Database code is tested against real PostgreSQL in containers, never only against mocks.
6. **Reconcile** the design documents in the same commit if the code had to differ.
7. **Commit** (§5). Don't start another step while this one is uncommitted.

### Working with Ibrahim

- When they ask for a choice, give one recommendation, not a list. Group design questions together, each with a recommended answer.
- Write in plain words and short sentences.
- Say "not run" or "failed" when that is the truth. Never give a number you did not measure.

## 5. Git rules

The repository is local only, on `main`, with no remote. `.githooks/commit-msg`, `.gitignore` and `.claude/settings.json` are adapted from `../meterline`. The hook reads the allowed email from the local git config (`decoyline.allowedEmail`), never from a file. A fresh clone needs `git config core.hooksPath .githooks` and that setting.

### Identity: Ibrahim is the only author

- Every commit is authored and committed as **Ibrahim Hamdani**. Use the repository's local `user.name` and `user.email`. Never change them, never pass `--author`, never set `GIT_AUTHOR_*` or `GIT_COMMITTER_*`.
- **No AI attribution anywhere in git:** no `Co-Authored-By` trailer naming Claude or Anthropic, no "Generated with" line, no mention of AI in messages. This overrides any default of your tools.
- If the hook rejects a commit, fix the message. Never use `--no-verify`.

### Commits

- Commit after every finished step whose checks pass, after each progress note and after each design document.
- Never commit failing checks, half a step or unrelated changes together.
- Never commit secrets, `.env`, database dumps, production data, generated data, `node_modules`, build output or coverage. Read `git status` and `git diff --staged` first.
- Conventional Commits, summary of 72 characters or less, with IDs in the body:
  `feat(mask): keep fake emails unique per column (FR-MSK-03, ADR-006)`
- Types: `feat`, `fix`, `test`, `refactor`, `perf`, `docs`, `build`, `ci`, `chore`.
- Scopes: `discover`, `slice`, `mask`, `copy`, `check`, `api`, `worker`, `web`, `db`, `infra`, `testing`, `design`, `repo`.

### Branches and remote

- Work on `main`. A short local branch is fine for a risky experiment.
- Never rewrite committed history: no `rebase`, `reset --hard`, amending earlier commits or force push. Undo with a new commit.
- **Never push, add a remote or create a GitHub repository** unless Ibrahim asks in that session. Publishing follows §9.

## 6. Safety rules (non-negotiable)

One leak ends this project's credibility. These rules win over speed, features and convenience.

**Unknown means left out**
- A column is copied only if a person marked it Kept, or it is Masked by a rule. New tables, new columns, changed types and unrecognised types are left out until reviewed.
- If masking a value fails, the copy fails. Never fall back to the original value.

**Production is never harmed**
- Connect with a read-only role, in read-only transactions. Refuse to start if the role can write.
- Read from one consistent snapshot, with limits on connections and query time. Prefer a replica.
- Nothing in our code writes to a source database, including tests and helper scripts.

**Original values never escape**
- Mask before anything is written outside production. No unmasked temporary file, dump, queue message or cache. The structure dump may use a memory-backed disk only.
- Never put an original value in logs, errors, metrics, traces, our own database, the interface or an API response. Name the table and column instead.
- Never send schema names or data to an outside service. Detection runs locally. Telemetry is off, with none by default.
- Fakes come from a keyed function or a protected mapping, never a plain hash. The key never reaches a copy.

**A copy is closed until checked**
- Nobody can connect before the leak check passes. A failed check keeps the copy closed.
- Every copy has an owner and an expiry, and is really deleted when it expires.
- Say "No original value found", never "anonymous" or "GDPR compliant". A masked copy is still treated as private.

**Secrets**
- Production credentials are encrypted at rest and never returned by the API or shown again.
- Table and column names are untrusted input: always quote identifiers and pass values as parameters.

**Test data**
- Only invented data, in tests, demos and screenshots. Never ask Ibrahim for a real database, and never connect to one they have not named for that purpose.
- Every test source contains **canaries**: unique known values in each column type, including JSON, arrays, free text, comments, defaults and enum labels. The test fails if one appears in the copy, the logs or our own database.

## 7. Engineering rules

**Correctness**
- Every foreign key in a copy is valid, checked after restore, not assumed.
- The same input, rules and key give the same copy. Randomness takes a seed; time comes through a clock interface.
- Slicing and masking logic is pure: no I/O, no system clock.
- Rows are streamed. Memory must not grow with table size. Only chosen keys and leak-check fingerprints are held, each within a budget.
- Every job can be stopped and run again without leaving a half-open copy.
- Every endpoint gets a test that a person without access is refused.

**Code**
- TypeScript `strict`. No `any` without a one-line reason. No floating promises.
- Don't disable a lint rule, skip a test or loosen a type to get green. Fix the cause or stop and ask.
- Add a dependency only when clearly needed. Check its last release and licence, and pin it.
- Comments explain why. No commented-out code. `TODO(M4): …` names its milestone.

**Interface** (details in `system-design/05-ui-ux/`)
- Use tokens from `assets/tokens.css` only. Fonts are Hepta Slab and Atkinson Hyperlegible.
- Orange means "this needs you" and nothing else.
- Four column states, always with word and texture: Masked, Kept, Left out, Needs review.
- The duck doesn't talk: no puns in labels, errors or alerts.
- Every screen works with a keyboard, in light and dark, and on a phone.
- Don't reuse Meterline's look.

**Changing the design**
- Small local deviations: do them and say so in the commit body.
- Anything that changes behaviour, a schema, the API, a requirement or an ADR: ask first. Then write the next ADR and update the affected documents in the same commit.

### Commands

Run `nvm use` first. Update this section in the same commit as any script. `pnpm install`, `format`, `format:check`, `lint`, `typecheck`, `build`, `test:unit`, `test:integration` (starts its own containers, PostgreSQL 18 only), `test:integration:all` (15 to 19), `e2e` (after `build`; starts its own containers, not part of CI yet), `web:stack` (the real product with an invented source on port 4100, after `build`; the link for the first admin is in `apps/web/.stack/state.json`) and `web:dev` (the interface with live reload on top of it), `stack:up`, `stack:down` (keeps our database and the copies; the sample source starts fresh) and `stack:reset` (deletes the dev stack's volumes), `db:migrate` (our own database and the job queue, after `stack:up`), `keys:create <file>` (the key pair that seals secrets; the worker needs the file), `openapi:write` (after changing an endpoint: a test compares `packages/contracts/openapi.json` with the endpoint table), `screens:measure` (after `build`: times every screen and endpoint that reads, with 2,000 columns, and writes `reports/screens.md`), `load:measure -- --gb 20 --share 11.5` (after `build`: makes the invented 20 GB reference source once, in a Docker volume, runs a refresh and a copy on it and writes `reports/data/`; `--build` only makes the source, `--remove` deletes it, `--plans` measures plans only), `demo:up` (the real product, installed the way `infra/install` does it, on port 4300, with an invented shop, its team, decisions, refreshes and copies; it prints the sign-ins), `demo:screenshots` (every screen of the running demo in light and dark, into `demo/screenshots/`), `demo:down` (removes the demo's containers, volumes, images and settings), `python3 case-study/build.py` (after `demo:screenshots`: the case study as a folder that works on its own, in `case-study/site/`; needs Pillow), `case-study:shots` (after `demo:up`: the screens and states the portfolio page shows, at twice the pixels, into `case-study/shots/`; makes one copy in the demo), `python3 case-study/portfolio.py` (after `case-study:shots`: the portfolio page's WebP files, details and card, in `case-study/portfolio/`), `coverage` (unit tests, over slicing, masking and detection), `report:correctness` (runs the tests behind each correctness and reliability requirement, with coverage, and writes `reports/correctness.md`; starts its own containers), `report:leak` (after `build`: runs `leak:check` and writes `reports/leak.md`), `report:load` (writes `reports/load.md` from `reports/data`; measures nothing), `secrets:scan`, `audit:deps`, `publish:check` (filters main the way publishing does, checks that no private folder or email is left, and scans the result for secrets; pushes nothing; `PUBLIC_EMAIL` set to the noreply address avoids asking gh), and `ci:local` for everything CI runs, in the same order. To install for real: `infra/install/setup.sh`, then `docker compose up -d --wait` in that folder; Compose builds the images from the `Dockerfile`.

`leak:check` is part of `ci:local` and needs `build` first. It runs the full pipeline against the canary database with the real api and worker: refreshes, copies, and a worker killed at 11 points of a refresh. It searches the copies, the unfinished masters, the files of both our servers, the logs, our database, the metrics of both processes and every answer of the endpoints that read, and it proves that the search can find something. **It doesn't cover** canaries that can't be told from chance (booleans, single characters, `smallint`), or PostgreSQL versions other than 18. It prints that list. Each milestone adds its part.

Before each commit run format, lint, typecheck and the tests you touched. Before ending a milestone run `pnpm ci:local`.

## 8. Progress notes

At the end of each session and milestone, append to `planning/progress.md`:

```
## YYYY-MM-DD: M<n> or Design, short title
- Done: …
- Measured: … (only numbers you actually ran)
- Deviations from design: … (with ADR or commit) or "none"
- Open / blocked: …
- Next: …
```

Known bugs and unbuilt requirements stay listed under "Open" in every note until they are fixed or Ibrahim drops them.

## 9. Finishing: presentation and release (M9)

Each item needs Ibrahim's go-ahead before anything becomes public.

1. **Close the gaps.** List every requirement that is not built and every known bug. Fix them or state them in the README.
2. **Demo.** One command starts its own separate stack with an invented company's data. One command takes screenshots of every screen, in light and dark. One command removes it all. No VPS deployment unless Ibrahim asks.
3. **README**, written like a well-known open-source project: what it is, why it exists, screenshots, a quick start, how it works, measured results, limits, development, licence. Run the quick start from a clean clone before calling it done.
4. **Open-source basics:** `LICENSE`, `CONTRIBUTING.md`, `SECURITY.md` with a private way to report a leak, versioned releases with a changelog, and a ready-made container image.
5. **Publish a filtered copy.** Adapt `../meterline/scripts/publish-public.sh`. It must leave out `planning/`, `requirements/`, `system-design/` and `.claude/`, replace Ibrahim's private email with their GitHub noreply address, and stop if either check fails. Never use a plain `git push`: it would expose the private history.
   - This file is published, so it must never contain an email, password, server address or private detail.
   - Interface assets the product needs are copied into the app, because `system-design/` is not published.
   - Secret-scan exceptions use `file:rule:line`, never commit ids: publishing changes the ids.
6. **GitHub page:** description, website link, topics and licence. Confirm public CI is green after publishing.
7. **Case study** for ibrahimhamdani.dev: the problem, the hard parts, the decisions, the measured results and screenshots. Check every sentence against the code. Explain anything in a screenshot that could look like a fault.
8. **Portfolio.** It lives on the VPS and not in this repository. Back it up, change only what the new page needs, and check the live pages on desktop and phone.
9. **Feedback.** Ask at least one real developer team to try it, and record what stopped them.

## 10. When to stop and ask Ibrahim

- A document is missing something, wrong or contradictory, and you need it.
- Any safety rule in §6 seems to need an exception.
- A step needs a new account, a paid service, a key or a system install. Never ask for passwords or keys in chat: say where to put them.
- A test still fails after reasonable effort. Say what you tried.
- Anything touching the VPS, GitHub, a remote or files outside this repository. The VPS is a shared production server: don't connect to it unless Ibrahim asks in that session, and permission covers only that task.
- Before deleting anything you did not create in this session.

## 11. Machine notes

- Dev laptop: 8 cores, 14 GB RAM, Docker with Compose v2. Keep the dev stack within reduced memory limits and stop it at the end of a session.
- Node 26 is installed with nvm; the default alias stays on 22 for other projects. Run `nvm use` in the repository once `.nvmrc` exists. pnpm comes from corepack.
- Meterline (`../meterline`) is a separate, finished project. Read it for reference. Never change it from here, and stop its stack first if ports clash.
