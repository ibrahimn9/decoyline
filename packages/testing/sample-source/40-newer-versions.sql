-- What only exists in newer versions. psql skips the block on older servers.
SET client_min_messages = warning;

SELECT current_setting('server_version_num')::integer >= 180000 AS has_18 \gset
\if :has_18
CREATE SCHEMA since_18;

CREATE TABLE since_18.virtual_columns (
  id    integer PRIMARY KEY,
  first text,
  shown text GENERATED ALWAYS AS (first || 'CANARY-virtual-column-0301@example.com') VIRTUAL
);
INSERT INTO since_18.virtual_columns VALUES (1, 'CANARY-virtual-input-0302');

CREATE EXTENSION btree_gist SCHEMA public;
CREATE TABLE since_18.prices (
  sku   text NOT NULL,
  valid daterange NOT NULL,
  PRIMARY KEY (sku, valid WITHOUT OVERLAPS)
);
CREATE TABLE since_18.discounts (
  sku   text NOT NULL,
  valid daterange NOT NULL,
  FOREIGN KEY (sku, PERIOD valid) REFERENCES since_18.prices (sku, PERIOD valid)
);
INSERT INTO since_18.prices VALUES ('CANARY-period-key-0303', '[2025-01-01,2026-01-01)');
INSERT INTO since_18.discounts VALUES ('CANARY-period-key-0303', '[2025-03-01,2025-04-01)');
\endif
