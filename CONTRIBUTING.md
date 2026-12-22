# Contributing

Thank you for helping. Decoyline copies production databases, so a change is judged first on
whether it can leak a real value, then on whether copies stay correct, then on everything else.

## Before you start

- **A leak or a vulnerability:** don't open an issue. Follow [SECURITY.md](SECURITY.md).
- **A bug:** open an issue with the PostgreSQL version, what you did and what you saw. Use
  invented data only.
- **A feature:** open an issue first, so we can agree on it before you write code.

## Development

You need Node (the version in `.nvmrc`), pnpm through corepack, and Docker with Compose v2. Tests
start their own PostgreSQL containers.

```sh
nvm use
corepack enable
pnpm install
pnpm build
pnpm web:stack      # the product with an invented source on http://localhost:4100
pnpm web:dev        # the interface with live reload, on top of web:stack
```

The first admin's link is in `apps/web/.stack/state.json`.

The checks, in the order CI runs them:

```sh
pnpm format:check
pnpm lint
pnpm typecheck
pnpm build
pnpm test:unit
pnpm test:integration      # PostgreSQL 18; test:integration:all runs 15 to 19
pnpm leak:check            # the whole pipeline against a database full of canaries
pnpm secrets:scan
pnpm audit:deps
```

`pnpm ci:local` runs all of them. [CLAUDE.md](CLAUDE.md) lists every command, and the rules the
project is built by.

## Layout

```
apps/api        HTTP API (NestJS on Fastify); it also serves the interface
apps/worker     runs refreshes, copies and checks as jobs
apps/web        the interface (React)
packages/engine structure, detection, slicing, masking, copying and the leak check
packages/db     migrations and queries for Decoyline's own database
packages/contracts  request and answer schemas, and openapi.json
infra/install   the install for one machine
demo            the one-command demo
reports         correctness, leak and load reports, and the scripts that measure them
```

Code comments name design decisions as `ADR-0nn` and design documents as `LLD n §m`. Those
documents are kept outside this repository; the comment says what matters where it is.

## Rules for a change

- **No real data, ever:** not in tests, issues, screenshots or logs. Tests use invented data, and
  every test source holds canaries: known values that must never appear in a copy, a log or our
  own database.
- **Unknown means left out.** A new type, column or object stays out of copies until a person
  decides about it. If masking a value fails, the copy fails.
- **Nothing writes to a source.** Not the product, not a test, not a script.
- **No original value in logs, errors, metrics or answers.** Name the table and column instead.
- **Names from a source are untrusted.** Quote identifiers and pass values as parameters. Lint
  refuses SQL built from joined strings: use the `sql` tag of `@decoyline/engine/sql`.
- **Database code is tested against real PostgreSQL** in containers, not only with mocks.
- Slicing, masking and detection are pure: no I/O, no clock, no randomness without a seed.
- Don't turn off a lint rule, skip a test or loosen a type to make a check pass.

## Commits and pull requests

- [Conventional Commits](https://www.conventionalcommits.org), with a summary of 72 characters or
  less: `fix(mask): keep fake emails unique per column`.
- One change per pull request, with its tests, and with the checks passing.
- Say in the description what you measured, and how. Write only numbers you ran.

## Releases

1. Set the version in `package.json`, and give its heading in [CHANGELOG.md](CHANGELOG.md) the
   release date: `## [0.2.0] - 2027-01-15`.
2. Once CI has passed on that commit, push the tag `v0.2.0` on it. The release workflow checks that
   the three agree, publishes the api and worker images to the GitHub container registry and
   writes the GitHub release from the changelog.

By contributing, you agree that your work is published under the [MIT licence](LICENSE).
