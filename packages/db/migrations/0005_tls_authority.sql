-- Most companies sign their database's certificate themselves. Without their authority's
-- certificate, the safe TLS modes can't work (FR-SRC-01). It is public, so it isn't sealed.
ALTER TABLE sources ADD COLUMN tls_authority text;

GRANT SELECT (tls_authority), INSERT (tls_authority), UPDATE (tls_authority)
  ON sources TO decoyline_api;
