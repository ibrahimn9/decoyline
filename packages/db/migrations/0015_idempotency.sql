-- Safe retries (LLD 6 §1, ADR-026): a POST with an Idempotency-Key gets the first answer again
-- for 24 hours. The first request claims the key; a repeat while it runs waits for it.
CREATE TABLE idempotency_keys (
  caller     uuid NOT NULL,                    -- a person or a token
  key        text NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  route      text NOT NULL,                    -- method and path: one key, one request
  status     smallint,                         -- NULL while the first request runs
  answer     jsonb,                            -- without passwords, tokens or links
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (caller, key)
);
CREATE INDEX idempotency_keys_by_age ON idempotency_keys (created_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_keys TO decoyline_api;
-- Tidying forgets them after 24 hours.
GRANT SELECT, DELETE ON idempotency_keys TO decoyline_worker;
