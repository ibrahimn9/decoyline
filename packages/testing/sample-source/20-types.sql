-- One column for each supported type. Row 1 holds the canaries, row 2 is empty.
SET client_min_messages = warning;

CREATE SCHEMA types;
CREATE EXTENSION citext SCHEMA public;
CREATE EXTENSION hstore SCHEMA public;

CREATE TYPE types.mood AS ENUM ('calm', 'CANARY-enum-label-0101@example.com', 'busy');
CREATE TYPE types.contact AS (label text, reachable boolean);
CREATE DOMAIN types.nickname AS text
  DEFAULT 'CANARY-domain-default-0102@example.com'
  CONSTRAINT not_a_canary CHECK (VALUE <> 'CANARY-domain-check-0103@example.com');
CREATE TYPE types.text_range AS RANGE (subtype = text);

CREATE TABLE types.scalars (
  id              integer PRIMARY KEY,
  c_smallint      smallint,
  c_integer       integer,
  c_bigint        bigint,
  c_numeric       numeric(20, 6),
  c_real          real,
  c_double        double precision,
  c_money         money,
  c_oid           oid,
  c_boolean       boolean,
  c_text          text,
  c_varchar       varchar(40),
  c_char          char(40),
  c_internal_char "char",
  c_name          name,
  c_citext        public.citext,
  c_bytea         bytea,
  c_date          date,
  c_time          time,
  c_timetz        timetz,
  c_timestamp     timestamp,
  c_timestamptz   timestamptz,
  c_interval      interval,
  c_uuid          uuid,
  c_json          json,
  c_jsonb         jsonb,
  c_jsonpath      jsonpath,
  c_hstore        public.hstore,
  c_xml           xml,
  c_inet          inet,
  c_cidr          cidr,
  c_macaddr       macaddr,
  c_macaddr8      macaddr8,
  c_bit           bit(32),
  c_varbit        bit varying(64),
  c_point         point,
  c_line          line,
  c_lseg          lseg,
  c_box           box,
  c_path          path,
  c_polygon       polygon,
  c_circle        circle,
  c_tsvector      tsvector,
  c_tsquery       tsquery,
  c_int4range     int4range,
  c_int8range     int8range,
  c_numrange      numrange,
  c_daterange     daterange,
  c_tsrange       tsrange,
  c_tstzrange     tstzrange,
  c_textrange     types.text_range,
  c_int8multirange int8multirange,
  c_pg_lsn        pg_lsn,
  c_enum          types.mood,
  c_composite     types.contact,
  c_domain        types.nickname
);

INSERT INTO types.scalars VALUES (
  1,
  27183,
  736451982,
  9182736450114,
  73645918.273645,
  8273645.5,
  6182736450.1147,
  '$7,364,591.82',
  3987654321,
  true,
  'CANARY-text-0110',
  'CANARY-varchar-0111',
  'CANARY-char-0112',
  'C',
  'CANARY-name-0113',
  'CANARY-citext-0114',
  convert_to('CANARY-bytea-0115', 'UTF8'),
  '1907-03-19',
  '04:53:17.364591',
  '05:41:29.736459+03',
  '1973-09-23 06:27:31.645918',
  '1974-10-24 07:28:32.459182+00',
  '41 years 7 mons 13 days 05:43:21.591827',
  'ca7a5700-47ab-4c0d-9e1f-5a3b7c9d0116',
  '{"CANARY-json-name-0117": "CANARY-json-value-0118"}',
  '{"CANARY-jsonb-name-0119": {"deep": ["CANARY-jsonb-value-0120"]}}',
  '$."CANARY-jsonpath-0121"',
  'CANARY-hstore-name-0122=>CANARY-hstore-value-0123',
  '<note kind="CANARY-xml-attribute-0124">CANARY-xml-text-0125</note>',
  '2001:db8:ca7a:57::126',
  '198.51.100.64/27',
  '00:00:5e:00:53:77',
  '00:00:5e:ff:fe:00:53:78',
  x'CA7A5731',
  B'110010100111101001010111001100101101',
  '(48.7154326,2.9154327)',
  '{7.364591,8.459182,9.591827}',
  '[(11.364591,12.459182),(13.591827,14.918273)]',
  '(21.364591,22.459182),(19.591827,18.918273)',
  '[(31.364591,32.459182),(33.591827,34.918273)]',
  '((41.364591,42.459182),(43.591827,44.918273),(45.182736,46.827364))',
  '<(51.364591,52.459182),53.591827>',
  '''CANARY-tsvector-0135'':1',
  '''CANARY-tsquery-0136''',
  '[736451937,736451999)',
  '[9182736450138,9182736459999)',
  '[736459.182739,736460.5)',
  '[1908-04-20,1908-05-20)',
  '["1975-11-25 08:29:33.591841","1975-11-26 00:00:00")',
  '["1976-12-26 09:31:34.918242+00","1976-12-27 00:00:00+00")',
  '[CANARY-range-bound-0143,ZZZ)',
  '{[9182736450144,9182736450999),[9182736452000,9182736453000)}',
  'CA7A57/91827145',
  'CANARY-enum-label-0101@example.com',
  '(CANARY-composite-0146,true)',
  'CANARY-domain-0147'
);
INSERT INTO types.scalars (id, c_domain) VALUES (2, NULL);

CREATE TABLE types.arrays (
  id          integer PRIMARY KEY,
  a_text      text[],
  a_text_2d   text[][],
  a_integer   integer[],
  a_bigint    bigint[],
  a_numeric   numeric[],
  a_uuid      uuid[],
  a_date      date[],
  a_timestamptz timestamptz[],
  a_inet      inet[],
  a_bytea     bytea[],
  a_jsonb     jsonb[],
  a_enum      types.mood[],
  a_composite types.contact[],
  a_domain    types.nickname[]
);
INSERT INTO types.arrays VALUES (
  1,
  ARRAY['plain', 'CANARY-text-array-0150'],
  ARRAY[['plain', 'plain'], ['plain', 'CANARY-nested-array-0151']],
  ARRAY[1, 736451152],
  ARRAY[1, 9182736450153],
  ARRAY[1, 73645918.154],
  ARRAY['ca7a5700-47ab-4c0d-9e1f-5a3b7c9d0155'::uuid],
  ARRAY['1909-05-21'::date],
  ARRAY['1977-01-27 10:32:35.182757+00'::timestamptz],
  ARRAY['10.47.113.158'::inet],
  ARRAY[convert_to('CANARY-bytea-array-0159', 'UTF8')],
  ARRAY['{"CANARY-jsonb-array-0160": 1}'::jsonb],
  ARRAY['CANARY-enum-label-0101@example.com'::types.mood],
  ARRAY[ROW('CANARY-composite-array-0161', false)::types.contact],
  ARRAY['CANARY-domain-array-0162'::types.nickname]
);
INSERT INTO types.arrays (id) VALUES (2);

-- Keys of each kind that ADR-006 remaps or keeps, with a table pointing at each.
CREATE TABLE types.key_uuid (id uuid PRIMARY KEY);
CREATE TABLE types.key_text (id text PRIMARY KEY);
CREATE TABLE types.key_bigint (id bigint PRIMARY KEY);
CREATE TABLE types.key_smallint (id smallint PRIMARY KEY);
CREATE TABLE types.key_users (
  id          integer PRIMARY KEY,
  uuid_id     uuid REFERENCES types.key_uuid,
  text_id     text REFERENCES types.key_text ON UPDATE CASCADE ON DELETE SET NULL,
  bigint_id   bigint REFERENCES types.key_bigint,
  smallint_id smallint REFERENCES types.key_smallint
);
INSERT INTO types.key_uuid VALUES ('ca7a5700-47ab-4c0d-9e1f-5a3b7c9d0170');
INSERT INTO types.key_text VALUES ('CANARY-text-key-0171');
INSERT INTO types.key_bigint VALUES (9182736450172);
INSERT INTO types.key_smallint VALUES (7);
INSERT INTO types.key_users
VALUES (1, 'ca7a5700-47ab-4c0d-9e1f-5a3b7c9d0170', 'CANARY-text-key-0171', 9182736450172, 7);

-- Columns that can't be empty, so leaving them out needs a blank (BR-12) or stops (BR-13).
CREATE TABLE types.mandatory (
  id        integer PRIMARY KEY,
  m_text    text NOT NULL,
  m_unique  text NOT NULL UNIQUE,
  m_integer integer NOT NULL,
  m_date    date NOT NULL,
  m_enum    types.mood NOT NULL,
  m_checked text NOT NULL CHECK (length(m_checked) >= 5)
);
INSERT INTO types.mandatory VALUES
  (1, 'CANARY-mandatory-0173', 'CANARY-mandatory-unique-0174', 736451175, '1910-06-22', 'calm',
   'CANARY-checked-0176'),
  (2, 'plain', 'plain', 2, '2020-01-01', 'busy', 'plain');
