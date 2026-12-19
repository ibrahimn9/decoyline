-- What each account may do (LLD 1, "Accounts"). A new table starts closed to both: the migration
-- that creates it also grants the rights it needs.

-- api: faces users. It can't read a sealed secret or a copy's password hash, and it can't say
-- that a refresh was released or a copy is ready.
GRANT SELECT, INSERT, UPDATE ON people TO decoyline_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions, invitations, source_roles TO decoyline_api;
GRANT SELECT, INSERT, UPDATE (revoked_at) ON api_tokens TO decoyline_api;

GRANT
  SELECT (id, name, host, port, database, username, tls_mode, mask_key_version, server_version,
          settings, schedule, checked_at, created_at),
  INSERT (name, host, port, database, username, tls_mode, sealed_password, settings, schedule),
  UPDATE (name, host, port, database, username, tls_mode, sealed_password, settings, schedule)
  ON sources TO decoyline_api;

GRANT SELECT ON source_tables, source_columns, source_objects TO decoyline_api;
GRANT SELECT, INSERT, DELETE ON source_links TO decoyline_api;

GRANT SELECT, INSERT, UPDATE ON column_rules, slice_rules TO decoyline_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON link_rules, object_rules TO decoyline_api;
GRANT SELECT, INSERT ON rule_versions TO decoyline_api;

GRANT SELECT, INSERT (source_id, state) ON plans TO decoyline_api;
GRANT SELECT, INSERT (source_id, rules_version, started_by) ON refreshes TO decoyline_api;
GRANT SELECT ON refresh_tables, checks TO decoyline_api;

GRANT
  SELECT (id, source_id, refresh_id, owner_id, token_id, shared, name, database_name, login_name,
          state, size_bytes, expires_at, created_at),
  INSERT (source_id, refresh_id, owner_id, token_id, shared, name, database_name, login_name,
          password_verifier, expires_at),
  UPDATE (shared, expires_at)
  ON copies TO decoyline_api;

GRANT SELECT, INSERT ON history TO decoyline_api;

-- worker: runs the jobs. It can't read who people are, or anything used to sign in.
GRANT SELECT (id, disabled_at) ON people TO decoyline_worker;

-- Only the worker deletes a source, because its copies and master must go first (FR-SRC-07).
GRANT
  SELECT,
  UPDATE (sealed_mask_key, mask_key_version, server_version, checked_at),
  DELETE
  ON sources TO decoyline_worker;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON source_tables, source_columns, source_links, source_objects TO decoyline_worker;

-- A column the worker adds can only start as Needs review (BR-10).
GRANT SELECT, INSERT (column_id, for_type), UPDATE ON column_rules TO decoyline_worker;
GRANT SELECT ON link_rules, object_rules, slice_rules TO decoyline_worker;
GRANT SELECT, INSERT ON rule_versions TO decoyline_worker;

GRANT SELECT, UPDATE (state, result, error) ON plans TO decoyline_worker;
GRANT SELECT, INSERT, UPDATE ON refreshes, refresh_tables TO decoyline_worker;
GRANT SELECT, INSERT ON checks TO decoyline_worker;
GRANT SELECT, UPDATE ON copies TO decoyline_worker;

GRANT INSERT ON history TO decoyline_worker;
