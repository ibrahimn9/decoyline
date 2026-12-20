#!/bin/sh
# Runs once, when the copies server is installed (LLD 5 §3).
set -eu

psql -v ON_ERROR_STOP=1 -v password="$COPIES_WORKER_PASSWORD" \
  --no-psqlrc --username "$POSTGRES_USER" --dbname postgres <<'SQL'
-- PostgreSQL lets every account open every database. Without this, a copy's account could open
-- these two. (template0 accepts no connection at all.)
REVOKE ALL ON DATABASE postgres FROM PUBLIC;
REVOKE ALL ON DATABASE template1 FROM PUBLIC;

-- The worker's account (COPIES_URL): it creates databases and accounts, and isn't a superuser.
CREATE ROLE decoyline_copies LOGIN NOSUPERUSER CREATEDB CREATEROLE PASSWORD :'password';
GRANT CONNECT ON DATABASE postgres TO decoyline_copies;
-- Sizes of the transaction log and of temporary files: they share the disk with the copies, and
-- a full disk stops the server.
GRANT EXECUTE ON FUNCTION pg_ls_waldir(), pg_ls_tmpdir() TO decoyline_copies;
SQL
