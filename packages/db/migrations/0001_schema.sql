-- Copied from LLD 1 (system-design/03-lld/01-metadata-schema.md).

CREATE TYPE role_kind     AS ENUM ('reviewer', 'developer');
CREATE TYPE column_state  AS ENUM ('needs_review', 'masked', 'kept', 'left_out');
CREATE TYPE link_mode     AS ENUM ('follow', 'required', 'soft', 'cut');
CREATE TYPE refresh_state AS ENUM ('queued', 'reading', 'building', 'checking', 'released', 'failed', 'cancelled', 'retired', 'withdrawn');
CREATE TYPE copy_state    AS ENUM ('requested', 'ready', 'closed', 'failed', 'expired', 'deleted');

-- People -------------------------------------------------------------------
CREATE TABLE people (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  email         text NOT NULL,
  name          text NOT NULL,
  password_hash text,                          -- Argon2id; NULL until the invitation is used
  is_admin      boolean NOT NULL DEFAULT false,
  disabled_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX people_email ON people (lower(email));

CREATE TABLE sessions (
  token_hash bytea PRIMARY KEY,                -- SHA-256 of a random 32-byte token
  person_id  uuid NOT NULL REFERENCES people ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE TABLE invitations (
  token_hash bytea PRIMARY KEY,
  person_id  uuid NOT NULL REFERENCES people ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);

-- Sources ------------------------------------------------------------------
CREATE TABLE sources (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  name             text NOT NULL UNIQUE,
  host             text NOT NULL,
  port             integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  database         text NOT NULL,
  username         text NOT NULL,
  tls_mode         text NOT NULL DEFAULT 'verify-full' CHECK (tls_mode IN ('verify-full', 'verify-ca', 'require', 'disable')),
  sealed_password  bytea NOT NULL,             -- only the worker can open it (ADR-011)
  sealed_mask_key  bytea,                      -- created by the worker
  mask_key_version integer NOT NULL DEFAULT 1,
  server_version   integer,
  settings         jsonb NOT NULL DEFAULT '{}',-- limits: connections, minutes, rows, key budget
  schedule         text,                       -- cron; NULL means manual
  checked_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE source_roles (
  source_id uuid NOT NULL REFERENCES sources ON DELETE CASCADE,
  person_id uuid NOT NULL REFERENCES people ON DELETE CASCADE,
  role      role_kind NOT NULL,
  PRIMARY KEY (source_id, person_id)
);

CREATE TABLE api_tokens (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  source_id  uuid NOT NULL REFERENCES sources ON DELETE CASCADE,
  created_by uuid NOT NULL REFERENCES people,
  name       text NOT NULL,
  role       role_kind NOT NULL,
  prefix     text NOT NULL,                    -- shown in lists, e.g. dl_7Kq2
  token_hash bytea NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

-- Structure, as last read ----------------------------------------------------
CREATE TABLE source_tables (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  source_id    uuid NOT NULL REFERENCES sources ON DELETE CASCADE,
  schema_name  text NOT NULL,
  table_name   text NOT NULL,
  key_columns  text[] NOT NULL DEFAULT '{}',   -- empty: no primary key (BR-26)
  row_estimate bigint NOT NULL DEFAULT 0,
  problem      text,                           -- why it can't be copied, if so
  gone_at      timestamptz,
  UNIQUE (source_id, schema_name, table_name)
);

CREATE TABLE source_columns (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  table_id      uuid NOT NULL REFERENCES source_tables ON DELETE CASCADE,
  column_name   text NOT NULL,
  type_name     text NOT NULL,
  nullable      boolean NOT NULL,
  is_unique     boolean NOT NULL,
  generated     boolean NOT NULL,              -- computed by PostgreSQL, never sent
  suggested     text,                          -- kind of data: name, email, phone…
  confidence    smallint CHECK (confidence BETWEEN 0 AND 100),
  reason        text,                          -- words and counts, never a value
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  gone_at       timestamptz,
  UNIQUE (table_id, column_name)
);

CREATE TABLE source_links (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  source_id       uuid NOT NULL REFERENCES sources ON DELETE CASCADE,
  child_table_id  uuid NOT NULL REFERENCES source_tables ON DELETE CASCADE,
  parent_table_id uuid NOT NULL REFERENCES source_tables ON DELETE CASCADE,
  child_columns   text[] NOT NULL,
  parent_columns  text[] NOT NULL,
  only_when       jsonb,                       -- {"column":"subject_type","equals":"Order"}
  declared        boolean NOT NULL,            -- false: added by a reviewer
  nullable        boolean NOT NULL,
  indexed         boolean NOT NULL,
  CHECK (cardinality(child_columns) = cardinality(parent_columns))
);

-- Functions, views, defaults, checks… that a detector matched (ADR-009)
CREATE TABLE source_objects (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  source_id   uuid NOT NULL REFERENCES sources ON DELETE CASCADE,
  kind        text NOT NULL,
  identity    text NOT NULL,
  fingerprint bytea NOT NULL,                  -- changes when the definition changes
  reason      text NOT NULL,
  UNIQUE (source_id, kind, identity)
);

-- Rules ----------------------------------------------------------------------
CREATE TABLE rule_versions (
  source_id  uuid NOT NULL REFERENCES sources ON DELETE CASCADE,
  version    integer NOT NULL,
  rules      jsonb NOT NULL,                   -- complete and frozen
  created_by uuid REFERENCES people,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, version)
);

CREATE TABLE column_rules (
  column_id  uuid PRIMARY KEY REFERENCES source_columns ON DELETE CASCADE,
  state      column_state NOT NULL DEFAULT 'needs_review',
  mask_kind  text,
  options    jsonb NOT NULL DEFAULT '{}',
  for_type   text NOT NULL,                    -- a decision holds for this type only (BR-11)
  reason     text,
  decided_by uuid REFERENCES people,
  decided_at timestamptz,
  CHECK ((state = 'masked') = (mask_kind IS NOT NULL)),
  CHECK (state = 'needs_review' OR decided_at IS NOT NULL)
);

CREATE TABLE link_rules (
  link_id    uuid PRIMARY KEY REFERENCES source_links ON DELETE CASCADE,
  mode       link_mode NOT NULL,
  decided_by uuid REFERENCES people,
  decided_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE object_rules (
  object_id  uuid PRIMARY KEY REFERENCES source_objects ON DELETE CASCADE,
  keep       boolean NOT NULL,
  for_print  bytea NOT NULL,
  reason     text NOT NULL,
  decided_by uuid NOT NULL REFERENCES people,
  decided_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE slice_rules (
  source_id      uuid PRIMARY KEY REFERENCES sources ON DELETE CASCADE,
  root_table_id  uuid NOT NULL REFERENCES source_tables,
  share          numeric(5, 2) NOT NULL CHECK (share BETWEEN 0.1 AND 100),
  always_include jsonb NOT NULL DEFAULT '[]',  -- sealed by the API: keys can be personal
  row_limit      bigint NOT NULL DEFAULT 50000000
);

-- Plans, refreshes, checks -----------------------------------------------------
CREATE TABLE plans (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  source_id  uuid NOT NULL REFERENCES sources ON DELETE CASCADE,
  state      text NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed')),
  result     jsonb,                            -- counts per table, reasons, warnings
  error      text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE refreshes (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  source_id      uuid NOT NULL REFERENCES sources ON DELETE CASCADE,
  rules_version  integer NOT NULL,
  state          refresh_state NOT NULL DEFAULT 'queued',
  master_name    text UNIQUE,
  data_as_of     timestamptz,                  -- the moment read; gives a copy its age (BR-40)
  size_bytes     bigint,
  waiting_columns integer NOT NULL DEFAULT 0,
  heartbeat_at   timestamptz,
  error_step     text,
  error_message  text,                         -- table and column, never a value
  started_by     uuid REFERENCES people,       -- NULL: the schedule
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  FOREIGN KEY (source_id, rules_version) REFERENCES rule_versions (source_id, version)
);
CREATE UNIQUE INDEX one_running_refresh ON refreshes (source_id)
  WHERE state IN ('queued', 'reading', 'building', 'checking');

CREATE TABLE refresh_tables (
  refresh_id   uuid NOT NULL REFERENCES refreshes ON DELETE CASCADE,
  table_label  text NOT NULL,
  rows_chosen  bigint NOT NULL DEFAULT 0,
  rows_read    bigint NOT NULL DEFAULT 0,
  rows_loaded  bigint NOT NULL DEFAULT 0,
  links_emptied bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (refresh_id, table_label)
);

CREATE TABLE checks (
  refresh_id uuid PRIMARY KEY REFERENCES refreshes ON DELETE CASCADE,
  passed     boolean NOT NULL,
  report     jsonb NOT NULL,                   -- counts, findings by column, limits
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Copies ---------------------------------------------------------------------
CREATE TABLE copies (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  source_id     uuid NOT NULL REFERENCES sources ON DELETE CASCADE,
  refresh_id    uuid REFERENCES refreshes,
  owner_id      uuid REFERENCES people,
  token_id      uuid REFERENCES api_tokens,
  shared        boolean NOT NULL DEFAULT false, -- visible to everyone with a role on the source
  name          text NOT NULL,
  database_name text NOT NULL UNIQUE,
  login_name    text NOT NULL UNIQUE,
  password_verifier text,                      -- SCRAM hash, never the password; erased once the account has it
  state         copy_state NOT NULL DEFAULT 'requested',
  size_bytes    bigint,
  expires_at    timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((owner_id IS NULL) <> (token_id IS NULL))
);
CREATE UNIQUE INDEX copy_name_in_use ON copies (source_id, name) WHERE state IN ('requested', 'ready');
CREATE INDEX copies_to_expire ON copies (expires_at) WHERE state IN ('ready', 'closed');

-- History: append only ---------------------------------------------------------
CREATE TABLE history (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  source_id  uuid,                             -- no foreign key: history outlives the source
  person_id  uuid,
  token_id   uuid,
  action     text NOT NULL,                    -- column.kept, refresh.failed, copy.created…
  subject    text NOT NULL,
  details    jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX history_by_source ON history (source_id, id DESC);

CREATE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append only', TG_TABLE_NAME;
END $$;
CREATE TRIGGER history_append_only BEFORE UPDATE OR DELETE ON history
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER rule_versions_frozen BEFORE UPDATE ON rule_versions
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
