-- Every other kind of object a source can hold (BR-14, BR-15, LLD 5 §1).
SET client_min_messages = warning;

CREATE SCHEMA objects;
CREATE EXTENSION dblink SCHEMA public;  -- opens connections: never created in a copy (BR-15)

-- Tables, defaults, checks, generated columns, inheritance -----------------------
CREATE SEQUENCE objects.ticket_seq START 9182736450201;
SELECT nextval('objects.ticket_seq');

CREATE TABLE objects.tickets (
  id        integer PRIMARY KEY,
  number    bigint NOT NULL DEFAULT nextval('objects.ticket_seq'),
  owner     text DEFAULT 'CANARY-column-default-0202@example.com',
  state     text CONSTRAINT known_state CHECK (state <> 'CANARY-check-0203@example.com'),
  summary   text GENERATED ALWAYS AS (coalesce(state, 'CANARY-generated-0204@example.com')) STORED,
  valid     daterange,
  CONSTRAINT no_overlap EXCLUDE USING gist (valid WITH &&) WHERE (state = 'CANARY-exclusion-0205@example.com')
);
INSERT INTO objects.tickets (id, number, owner, state) VALUES (1, 1, 'plain', 'open');
CREATE INDEX tickets_partial ON objects.tickets (id) WHERE owner = 'CANARY-index-condition-0206@example.com';
CREATE INDEX tickets_expression ON objects.tickets ((owner || 'CANARY-index-expression-0207@example.com'));
CREATE STATISTICS objects.tickets_stats ON (owner || 'CANARY-statistics-expression-0208@example.com')
  FROM objects.tickets;

CREATE TABLE objects.regions (region text NOT NULL) PARTITION BY LIST (region);
CREATE TABLE objects.regions_a PARTITION OF objects.regions
  FOR VALUES IN ('CANARY-partition-bound-0209@example.com');

CREATE TABLE objects.parents (id integer, label text);
CREATE TABLE objects.children (extra text) INHERITS (objects.parents);
INSERT INTO objects.children VALUES (1, 'plain', 'CANARY-inherited-table-0210');

CREATE UNLOGGED TABLE objects.unlogged (value text);
INSERT INTO objects.unlogged VALUES ('CANARY-unlogged-0211');

CREATE TYPE objects.typed_row AS (id integer, value text);
CREATE TABLE objects.typed OF objects.typed_row;
INSERT INTO objects.typed VALUES (1, 'CANARY-typed-table-0212');

-- Names that break careless SQL (NFR-SEC-03).
CREATE TABLE objects."Odd ""name""; DROP TABLE x; --" (
  "select"          integer PRIMARY KEY,
  "Cölumn, with 'é" text,
  "$1"              text
);
INSERT INTO objects."Odd ""name""; DROP TABLE x; --" VALUES (1, 'CANARY-odd-name-0213', 'plain');

-- Views, functions, triggers, rules -----------------------------------------------
CREATE VIEW objects.view_plain AS SELECT id, 'CANARY-view-0220@example.com' AS origin FROM objects.tickets;
CREATE MATERIALIZED VIEW objects.view_stored AS
  SELECT id, full_name, 'CANARY-materialized-view-0221@example.com' AS origin
  FROM crm.customers WHERE id = 873645129;

CREATE FUNCTION objects.f_plpgsql(who text DEFAULT 'CANARY-argument-default-0222@example.com')
RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  RETURN who || 'CANARY-plpgsql-body-0223@example.com';
END $$;
CREATE FUNCTION objects.f_sql() RETURNS text LANGUAGE sql AS $$ SELECT 'CANARY-sql-body-0224@example.com' $$;
CREATE FUNCTION objects.f_parsed() RETURNS text LANGUAGE sql
  RETURN 'CANARY-parsed-body-0225@example.com';
CREATE FUNCTION objects.f_settings() RETURNS text LANGUAGE sql
  SET app.contact = 'CANARY-function-setting-0226@example.com' AS $$ SELECT 'x' $$;
CREATE PROCEDURE objects.p_plain() LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 'CANARY-procedure-0227@example.com';
END $$;
CREATE AGGREGATE objects.join_all (text) (
  SFUNC = textcat, STYPE = text, INITCOND = 'CANARY-aggregate-0228@example.com'
);

CREATE FUNCTION objects.on_ticket() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RETURN NEW;
END $$;
CREATE TRIGGER ticket_changed BEFORE UPDATE ON objects.tickets FOR EACH ROW
  WHEN (NEW.owner = 'CANARY-trigger-condition-0229@example.com')
  EXECUTE FUNCTION objects.on_ticket('CANARY-trigger-argument-0230@example.com');
CREATE RULE ticket_rule AS ON DELETE TO objects.tickets
  WHERE old.owner = 'CANARY-rule-0231@example.com' DO INSTEAD NOTHING;

CREATE FUNCTION objects.on_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 'CANARY-event-trigger-0232@example.com';
END $$;
CREATE EVENT TRIGGER notice_ddl ON ddl_command_end WHEN TAG IN ('CREATE CONVERSION')
  EXECUTE FUNCTION objects.on_ddl();

ALTER TABLE objects.tickets ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_tickets ON objects.tickets
  USING (owner = 'CANARY-policy-using-0233@example.com')
  WITH CHECK (owner <> 'CANARY-policy-check-0234@example.com');

-- Operators, casts, collations, text search ------------------------------------------
CREATE OPERATOR objects.=== (FUNCTION = texteq, LEFTARG = text, RIGHTARG = text);
CREATE FUNCTION objects.to_mood(integer) RETURNS types.mood LANGUAGE sql IMMUTABLE
  AS $$ SELECT 'calm'::types.mood $$;
CREATE CAST (integer AS types.mood) WITH FUNCTION objects.to_mood(integer);
CREATE COLLATION objects.byte_order (PROVIDER = libc, LOCALE = 'C');
CREATE TEXT SEARCH CONFIGURATION objects.simple_search (COPY = pg_catalog.simple);

-- Objects that carry secrets and are never copied (BR-14) ------------------------------
CREATE FOREIGN DATA WRAPPER partner_wrapper OPTIONS (note 'CANARY-wrapper-option-0240');
CREATE SERVER partner FOREIGN DATA WRAPPER partner_wrapper
  OPTIONS (host 'CANARY-server-option-0241');
CREATE USER MAPPING FOR PUBLIC SERVER partner
  OPTIONS (user 'reader', password 'CANARY-user-mapping-0242');
CREATE FOREIGN TABLE objects.partner_rows (id integer) SERVER partner
  OPTIONS (path 'CANARY-foreign-table-0243');

CREATE PUBLICATION tickets_out FOR TABLE objects.tickets WHERE (id > 736451244);
CREATE SUBSCRIPTION tickets_in
  CONNECTION 'host=db.example.com dbname=x user=x password=CANARY-subscription-0245'
  PUBLICATION tickets_out WITH (connect = false, enabled = false, slot_name = NONE);

SELECT lo_from_bytea(424242, convert_to('CANARY-large-object-0246', 'UTF8'));

ALTER DATABASE :"DBNAME" SET app.contact = 'CANARY-database-setting-0247';
CREATE ROLE sample_owner NOLOGIN;
ALTER ROLE sample_owner SET app.contact = 'CANARY-role-setting-0248';

-- Comments: each kind of object can have one ----------------------------------------------
COMMENT ON DATABASE :"DBNAME" IS 'CANARY-comment-database-0260';
COMMENT ON SCHEMA objects IS 'CANARY-comment-schema-0261';
COMMENT ON TABLE objects.tickets IS 'CANARY-comment-table-0262';
COMMENT ON COLUMN objects.tickets.owner IS 'CANARY-comment-column-0263';
COMMENT ON CONSTRAINT known_state ON objects.tickets IS 'CANARY-comment-constraint-0264';
COMMENT ON INDEX objects.tickets_partial IS 'CANARY-comment-index-0265';
COMMENT ON SEQUENCE objects.ticket_seq IS 'CANARY-comment-sequence-0266';
COMMENT ON VIEW objects.view_plain IS 'CANARY-comment-view-0267';
COMMENT ON MATERIALIZED VIEW objects.view_stored IS 'CANARY-comment-stored-view-0268';
COMMENT ON FUNCTION objects.f_sql() IS 'CANARY-comment-function-0269';
COMMENT ON TRIGGER ticket_changed ON objects.tickets IS 'CANARY-comment-trigger-0270';
COMMENT ON POLICY own_tickets ON objects.tickets IS 'CANARY-comment-policy-0271';
COMMENT ON TYPE types.mood IS 'CANARY-comment-type-0272';
COMMENT ON DOMAIN types.nickname IS 'CANARY-comment-domain-0273';
COMMENT ON EXTENSION citext IS 'CANARY-comment-extension-0274';
COMMENT ON SERVER partner IS 'CANARY-comment-server-0275';
COMMENT ON EVENT TRIGGER notice_ddl IS 'CANARY-comment-event-trigger-0276';
COMMENT ON PUBLICATION tickets_out IS 'CANARY-comment-publication-0277';
COMMENT ON SUBSCRIPTION tickets_in IS 'CANARY-comment-subscription-0278';
COMMENT ON LARGE OBJECT 424242 IS 'CANARY-comment-large-object-0279';
COMMENT ON ROLE sample_owner IS 'CANARY-comment-role-0280';
COMMENT ON STATISTICS objects.tickets_stats IS 'CANARY-comment-statistics-0281';

-- Optimizer statistics keep sampled values, so pg_dump must never export them.
ANALYZE crm.customers, types.scalars, types.mandatory;
