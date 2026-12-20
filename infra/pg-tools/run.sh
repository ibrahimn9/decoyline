#!/bin/sh
# Runs pg_dump or pg_restore from the official PostgreSQL image, for machines that don't have them.
# Called through <major>/bin/<tool>, the layout of Debian's packages (PG_TOOLS_DIR). For development
# and tests only: the worker's own image contains the real tools.
set -eu

tool=$(basename "$0")
major=$(basename "$(dirname "$(dirname "$0")")")
case "$major" in
  15) image=postgres:15.20-alpine ;;
  16) image=postgres:16.16-alpine ;;
  17) image=postgres:17.12-alpine ;;
  18) image=postgres:18.7-alpine ;;
  19) image=postgres:19.0-alpine ;;
  *) echo "no PostgreSQL $major" >&2; exit 1 ;;
esac

# Files named in the arguments or the environment are passed on, read-only. Settings go by name,
# so a password is never part of a command line.
set -- "$image" "$tool" "$@"
for word in "$@" "${PGSSLROOTCERT:-}"; do
  case "$word" in
    /*) if [ -f "$word" ]; then set -- --volume "$word:$word:ro" "$@"; fi ;;
  esac
done
for name in PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD PGSSLMODE PGSSLROOTCERT PGGSSENCMODE \
  PGAPPNAME PGTZ PGCONNECT_TIMEOUT; do
  set -- --env "$name" "$@"
done
exec docker run --rm --interactive --network host --user "$(id -u):$(id -g)" "$@"
