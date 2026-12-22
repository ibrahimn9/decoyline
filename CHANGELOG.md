# Changelog

Every release is listed here, the newest first. Versions follow [Semantic Versioning](https://semver.org).
The release workflow takes the notes of a version from this file.

## [0.1.0] - 2026-12-22

The first release.

### Added

- Connects to PostgreSQL 15 to 19 with an account that can only read, and refuses one that can
  write. Reads one consistent snapshot, with limits on connections and query time.
- Finds personal data by column names, types and sampled values, locally. Every column starts as
  Needs review and stays out of copies until a person marks it Masked or Kept. New tables, new
  columns and changed types are left out until reviewed.
- Slices from a root table and a share, with every row that belongs to the chosen rows: cycles,
  self-references, composite keys, partitions and links added by hand. A plan counts the rows
  before anything is copied.
- Masks with keyed fakes that stay the same across tables and refreshes: names, emails, phones,
  addresses, IBANs, cards, dates, keys, JSON fields and free text. Unique columns stay unique.
  If a value can't be masked, the refresh fails.
- Refreshes make a masked master on the copies server, check every foreign key, and run a leak
  check that searches the master for the originals. Nobody can connect before the check passes.
- One-click copies from the latest released refresh, each with an owner, an expiry and its own
  account. Expired copies are deleted.
- People with three roles (admin, reviewer, developer), invitations, tokens for scripts, a history
  nobody can change, and schedules.
- The web interface: copies, columns, slice, proof, history and settings, in light and dark, with
  a keyboard and on a phone.
- An HTTP API described in `packages/contracts/openapi.json`.
- Images for the api and the worker, an install with Docker Compose and one settings file, and a
  one-command demo.

[0.1.0]: https://github.com/ibrahimn9/decoyline/releases/tag/v0.1.0
