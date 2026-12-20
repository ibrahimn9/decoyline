#!/bin/sh
# Decoyline's account on the source, created the way the setup screen says (LLD 2 §1).
set -eu

psql -v ON_ERROR_STOP=1 -v password="$SOURCE_READER_PASSWORD" \
  --no-psqlrc --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
CREATE ROLE decoyline_reader LOGIN PASSWORD :'password' CONNECTION LIMIT 5;
GRANT pg_read_all_data TO decoyline_reader;
-- objects.tickets uses row-level security.
ALTER ROLE decoyline_reader BYPASSRLS;
SQL
