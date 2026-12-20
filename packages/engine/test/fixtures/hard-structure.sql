-- Objects that need something a copy can't have. `jane@example.com` is what nobody decided about.
GRANT pg_read_all_data TO decoyline_reader;
CREATE EXTENSION dblink;
CREATE SCHEMA empty;
CREATE FUNCTION judge(text) RETURNS boolean IMMUTABLE LANGUAGE sql
  AS $$ SELECT $1 <> 'jane@example.com' $$;
CREATE DOMAIN judged AS text CHECK (judge(VALUE));
CREATE VIEW first_view AS SELECT judge('x') AS ok;
CREATE VIEW second_view AS SELECT ok FROM first_view;
CREATE FUNCTION reads_view() RETURNS SETOF second_view LANGUAGE sql AS 'SELECT * FROM second_view';

-- A column whose type can't exist, in every place that can use a column.
CREATE TABLE parents (
  id integer PRIMARY KEY,
  odd dblink_pkey_results,
  plain text CHECK (judge(plain)),
  length integer GENERATED ALWAYS AS (char_length('jane@example.com' || id::text)) STORED NOT NULL,
  UNIQUE (id, odd),
  CHECK (odd IS NULL),
  CONSTRAINT plain_rule CHECK (plain <> 'a,b)')
);
CREATE INDEX odd_index ON parents (odd, id);
CREATE INDEX judged_index ON parents (judge(plain));
ALTER TABLE parents ALTER COLUMN odd SET STATISTICS 5;
CREATE SEQUENCE odd_numbers START 777 OWNED BY parents.odd;
CREATE VIEW sees_odd AS SELECT id, odd FROM parents;
CREATE TABLE heirs (extra text DEFAULT 'b') INHERITS (parents);
CREATE TABLE children (
  id serial PRIMARY KEY,
  parent_id integer REFERENCES parents,
  noted judged DEFAULT 'y'
);

-- A check and an index with a personal text, taken over by partitions.
CREATE TABLE events (
  id bigint,
  at date NOT NULL,
  who text,
  CONSTRAINT who_rule CHECK (who <> 'jane@example.com'),
  PRIMARY KEY (id, at)
) PARTITION BY RANGE (at);
CREATE INDEX ON events (who) WHERE who <> 'jane@example.com';
CREATE TABLE events_old PARTITION OF events FOR VALUES FROM (MINVALUE) TO ('2025-01-01');
CREATE TABLE events_new (
  at date NOT NULL,
  who text,
  id bigint NOT NULL,
  CONSTRAINT who_rule CHECK (who <> 'jane@example.com')
);
ALTER TABLE events ATTACH PARTITION events_new FOR VALUES FROM ('2025-01-01') TO (MAXVALUE);
CREATE TABLE event_notes (event_id bigint, at date, FOREIGN KEY (event_id, at) REFERENCES events);

-- The partition of a partition can't be created.
CREATE TABLE regions (id integer, region text, note text, PRIMARY KEY (id, region))
  PARTITION BY LIST (region);
CREATE TABLE regions_a PARTITION OF regions FOR VALUES IN ('a', 'jane@example.com')
  PARTITION BY LIST (region);
CREATE TABLE regions_a1 PARTITION OF regions_a FOR VALUES IN ('jane@example.com');
CREATE INDEX only_here ON regions_a1 (note);
CREATE VIEW one_part AS SELECT * FROM regions_a;
CREATE TABLE region_notes (
  id integer,
  region text,
  FOREIGN KEY (id, region) REFERENCES regions
);

CREATE TYPE odd_pair AS (id integer, odd dblink_pkey_results);
CREATE TABLE of_type OF odd_pair;
CREATE TABLE keyed (region judged, id integer) PARTITION BY LIST (region);
CREATE UNLOGGED TABLE fragile (id integer GENERATED ALWAYS AS IDENTITY (START WITH 555));
CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TRIGGER touched BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION touch();
CREATE FUNCTION sealed(text) RETURNS text LEAKPROOF LANGUAGE sql AS 'SELECT $1';
