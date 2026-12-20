-- People whose data is masked, and tables where somebody copied it to. All of it is invented.
GRANT pg_read_all_data TO decoyline_reader;
CREATE EXTENSION hstore;
CREATE EXTENSION citext;
CREATE DOMAIN remark AS text;

CREATE TABLE people (
  id      integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name    text, email text UNIQUE, phone text, card text, iban text, ip inet, home text,
  company text, code text, uid uuid, site text, story text, profile jsonb,
  short   varchar(4),
  invited integer REFERENCES people
);
INSERT INTO people (name, email, phone, card, iban, ip, home, company, code, uid, site, story,
                    profile, short, invited)
SELECT 'Person' || chr(65 + i % 26) || 'x Family' || i, 'person' || i || '@shop.test',
       '+33 1 99 11 ' || to_char(i / 100, 'FM00') || ' ' || to_char(i % 100, 'FM00'),
       '999900' || to_char(i, 'FM0000000000'), 'FR33' || to_char(i, 'FM00000000000000000000000'),
       ('10.9.' || i / 250 || '.' || 1 + i % 250)::inet,
       i || ' Quiet Harbour Road, 7' || to_char(i, 'FM0000') || ' Sometown',
       'Harbour' || i || ' Trading House', 'CUST-' || i, md5(i::text)::uuid,
       'https://people.test/u/' || i,
       'They called on day ' || i || ' about a parcel that never came',
       jsonb_build_object('contact', jsonb_build_object('mail', 'json' || i || '@shop.test'),
                          'plan', 'basic', 'remark', 'ok'),
       'c' || i % 900, nullif(i - 1, 0)
FROM generate_series(1, 400) i;

-- Each column is kept, and holds one thing of person 7 in row 1.
CREATE TABLE copied_to (
  id         integer PRIMARY KEY,
  person_id  integer NOT NULL REFERENCES people,
  in_text    text, in_words text, in_link text, in_array text[], in_json jsonb, in_key jsonb,
  in_list    json, in_xml xml, in_hstore hstore, in_bytes bytea, in_domain remark,
  in_citext  citext, in_varchar varchar(80), in_char char(60), in_range text,
  phone_bare text, phone_home text, card_dashes text, iban_spaces text, name_turned text,
  home_part  text, story_part text, code_word text, uid_text text, ip_port text, company_words text
);
INSERT INTO copied_to (id, person_id) SELECT i, i FROM generate_series(1, 400) i;
UPDATE copied_to SET
  in_text = 'person7@shop.test', in_words = 'ask <Person7@Shop.Test>, please',
  in_link = 'https://x.test/?u=CUST-7&next=1', in_array = ARRAY['a', 'person7@shop.test'],
  in_json = '{"deep": [{"who": "json7@shop.test"}]}', in_key = '{"person7@shop.test": 1}',
  in_list = '["PersonHx Family7"]', in_xml = '<a b="person7@shop.test">x</a>',
  in_hstore = 'who=>person7@shop.test', in_bytes = convert_to('mail person7@shop.test', 'UTF8'),
  in_domain = 'person7@shop.test', in_citext = 'PERSON7@SHOP.TEST',
  in_varchar = 'person7@shop.test', in_char = 'person7@shop.test', in_range = 'CUST-7',
  phone_bare = 'tel 33199110007', phone_home = '01 99 11 00 07', card_dashes = '9999-0000-0000-0007',
  iban_spaces = 'on FR33 0000 0000 0000 0000 0000 007 since May', name_turned = 'family7, personhx',
  home_part = 'left at 7 Quiet Harbour Road yesterday',
  story_part = '...on day 7 about a parcel...', code_word = 'see CUST-7.',
  uid_text = '8f14e45f-ceea-167a-5a36-dedd4bea2543', ip_port = 'from 10.9.0.8:443',
  company_words = 'Harbour7 Trading House'
WHERE id = 1;

-- Kept, with values that only look alike. Nothing here belongs to a person.
CREATE TABLE harmless (
  id      integer PRIMARY KEY,
  words   text NOT NULL, numbers text NOT NULL, kinds text[] NOT NULL, settings jsonb NOT NULL
);
INSERT INTO harmless
SELECT i, 'Order ' || i || ' of the basic plan, sent on day 7', 'R' || i,
       ARRAY['basic', 'c7', 'day 7'], '{"plan": "basic", "mail": "none"}'
FROM generate_series(1, 400) i;

CREATE TABLE left_out (
  id integer PRIMARY KEY, secret text, needed text NOT NULL, one_each text NOT NULL UNIQUE,
  size numeric(10, 2) NOT NULL, born date NOT NULL, token uuid NOT NULL UNIQUE,
  flag boolean NOT NULL, person_id integer REFERENCES people
);
INSERT INTO left_out SELECT i, 's', 'n' || i, 'o' || i, i, '2001-01-01', gen_random_uuid(), true, i
FROM generate_series(1, 400) i;

CREATE MATERIALIZED VIEW people_by_name AS SELECT name, home, count(*) FROM people GROUP BY 1, 2;
ALTER TABLE harmless FORCE ROW LEVEL SECURITY;
ALTER TABLE harmless ENABLE ROW LEVEL SECURITY;
CREATE POLICY some_rows ON harmless USING (id < 10);
ANALYZE;
