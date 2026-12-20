/**
 * Every known value planted in the sample source, and where it is. After a refresh, none of them
 * may appear outside the source (NFR-SAF-01).
 */
export interface Canary {
  /** Safe to print: names the canary without showing its value. */
  id: string;
  /** Where the search must find it: `schema.table.column`, or a system catalog. */
  place: string;
  /**
   * How the value looks when PostgreSQL or a log prints it. `text` values are unmistakable and
   * are also searched for in any letter case, in hexadecimal and in base64. `exact` values, such
   * as numbers and dates, count only when no other digit touches them.
   */
  kind: 'text' | 'exact';
  forms: readonly string[];
  /** The oldest version that has this kind of object. */
  since?: number;
}

const text = (place: string, value: string, since?: number): Canary => ({
  id: value,
  place,
  kind: 'text',
  forms: [value],
  ...(since === undefined ? {} : { since }),
});

const exact = (place: string, ...forms: [string, ...string[]]): Canary => ({
  id: `value of ${place}`,
  place,
  kind: 'exact',
  forms,
});

const uuid = (place: string, value: string) => exact(place, value, value.replaceAll('-', ''));

/**
 * Invented, and nobody's: French numbers never begin with 01 00, and 10.… is a private network.
 * Nor are they in the small ranges that our fakes come from, for fiction or documentation: there,
 * the fake of somebody else would sometimes equal a canary.
 */
export const CANARIES: readonly Canary[] = [
  // 10-shop.sql
  exact('crm.customers.id', '873645129'),
  text('crm.customers.full_name', 'CANARY-customer-name-0001'),
  text('crm.customers.email', 'CANARY-customer-email-0002'),
  exact('crm.customers.phone', '+33 1 00 00 47 11', '33100004711', '0100004711', '01 00 00 47 11'),
  exact('crm.customers.birth_date', '1931-02-27'),
  exact('crm.customers.iban', 'FR3399999999990047110081234', 'FR33 9999 9999 9900 4711 0081 234'),
  exact('crm.customers.card_number', '9999990047110081', '9999 9900 4711 0081'),
  exact('crm.customers.last_ip', '10.47.113.77'),
  text('crm.customers.profile', 'CANARY-profile-value-0003'),
  text('crm.customers.profile', 'CANARY-json-key-0004'),
  text('crm.customers.note', 'CANARY-note-email-0005'),
  exact('crm.customers.created_at', '2023-11-05 03:17:42.918273', '2023-11-05T03:17:42.918'),
  exact('crm.addresses.id', '873645130'),
  text('crm.addresses.street', 'CANARY-street-0006'),
  text('crm.addresses.city', 'CANARY-city-0007'),
  exact('sales.orders_2025_b.id', '918273645001'),
  text('sales.orders_2025_b.delivery_note', 'CANARY-partition-row-0008'),
  text('crm.sign_ins.user_agent', 'CANARY-no-primary-key-0009'),
  uuid('crm.attachments.id', 'ca7a5700-47ab-4c0d-9e1f-5a3b7c9d0010'),
  text('crm.attachments.file_name', 'CANARY-file-name-0011'),
  exact('crm.customers_id_seq', '873645131'),

  // 20-types.sql
  text('pg_enum', 'CANARY-enum-label-0101'),
  text('pg_type', 'CANARY-domain-default-0102'),
  text('constraint definitions', 'CANARY-domain-check-0103'),
  exact('types.scalars.c_integer', '736451982'),
  exact('types.scalars.c_bigint', '9182736450114'),
  exact('types.scalars.c_numeric', '73645918.273645'),
  exact('types.scalars.c_real', '8273645.5', '8.2736455e+06'),
  exact('types.scalars.c_double', '6182736450.1147'),
  exact('types.scalars.c_money', '7,364,591.82', '7364591.82'),
  exact('types.scalars.c_oid', '3987654321'),
  text('types.scalars.c_text', 'CANARY-text-0110'),
  text('types.scalars.c_varchar', 'CANARY-varchar-0111'),
  text('types.scalars.c_char', 'CANARY-char-0112'),
  text('types.scalars.c_name', 'CANARY-name-0113'),
  text('types.scalars.c_citext', 'CANARY-citext-0114'),
  text('types.scalars.c_bytea', 'CANARY-bytea-0115'),
  exact('types.scalars.c_date', '1907-03-19'),
  exact('types.scalars.c_time', '04:53:17.364591'),
  exact('types.scalars.c_timetz', '05:41:29.736459'),
  exact('types.scalars.c_timestamp', '1973-09-23 06:27:31.645918', '1973-09-23T06:27:31.645'),
  exact('types.scalars.c_timestamptz', '1974-10-24 07:28:32.459182', '1974-10-24T07:28:32.459'),
  exact('types.scalars.c_interval', '05:43:21.591827'),
  uuid('types.scalars.c_uuid', 'ca7a5700-47ab-4c0d-9e1f-5a3b7c9d0116'),
  text('types.scalars.c_json', 'CANARY-json-name-0117'),
  text('types.scalars.c_json', 'CANARY-json-value-0118'),
  text('types.scalars.c_jsonb', 'CANARY-jsonb-name-0119'),
  text('types.scalars.c_jsonb', 'CANARY-jsonb-value-0120'),
  text('types.scalars.c_jsonpath', 'CANARY-jsonpath-0121'),
  text('types.scalars.c_hstore', 'CANARY-hstore-name-0122'),
  text('types.scalars.c_hstore', 'CANARY-hstore-value-0123'),
  text('types.scalars.c_xml', 'CANARY-xml-attribute-0124'),
  text('types.scalars.c_xml', 'CANARY-xml-text-0125'),
  exact('types.scalars.c_inet', '2001:db8:ca7a:57::126'),
  exact('types.scalars.c_cidr', '198.51.100.64/27'),
  exact('types.scalars.c_macaddr', '00:00:5e:00:53:77'),
  exact('types.scalars.c_macaddr8', '00:00:5e:ff:fe:00:53:78'),
  exact('types.scalars.c_bit', '11001010011110100101011100110001'),
  exact('types.scalars.c_varbit', '110010100111101001010111001100101101'),
  exact('types.scalars.c_point', '48.7154326'),
  exact('types.scalars.c_line', '8.459182'),
  exact('types.scalars.c_lseg', '13.591827'),
  exact('types.scalars.c_box', '22.459182'),
  exact('types.scalars.c_path', '33.591827'),
  exact('types.scalars.c_polygon', '45.182736'),
  exact('types.scalars.c_circle', '53.591827'),
  text('types.scalars.c_tsvector', 'CANARY-tsvector-0135'),
  text('types.scalars.c_tsquery', 'CANARY-tsquery-0136'),
  exact('types.scalars.c_int4range', '736451937'),
  exact('types.scalars.c_int8range', '9182736450138'),
  exact('types.scalars.c_numrange', '736459.182739'),
  exact('types.scalars.c_daterange', '1908-04-20'),
  exact('types.scalars.c_tsrange', '1975-11-25 08:29:33.591841'),
  exact('types.scalars.c_tstzrange', '1976-12-26 09:31:34.918242'),
  text('types.scalars.c_textrange', 'CANARY-range-bound-0143'),
  exact('types.scalars.c_int8multirange', '9182736450144'),
  exact('types.scalars.c_pg_lsn', 'CA7A57/91827145'),
  text('types.scalars.c_composite', 'CANARY-composite-0146'),
  text('types.scalars.c_domain', 'CANARY-domain-0147'),
  text('types.arrays.a_text', 'CANARY-text-array-0150'),
  text('types.arrays.a_text_2d', 'CANARY-nested-array-0151'),
  exact('types.arrays.a_integer', '736451152'),
  exact('types.arrays.a_bigint', '9182736450153'),
  exact('types.arrays.a_numeric', '73645918.154'),
  uuid('types.arrays.a_uuid', 'ca7a5700-47ab-4c0d-9e1f-5a3b7c9d0155'),
  exact('types.arrays.a_date', '1909-05-21'),
  exact('types.arrays.a_timestamptz', '1977-01-27 10:32:35.182757', '1977-01-27T10:32:35.182'),
  exact('types.arrays.a_inet', '10.47.113.158'),
  text('types.arrays.a_bytea', 'CANARY-bytea-array-0159'),
  text('types.arrays.a_jsonb', 'CANARY-jsonb-array-0160'),
  text('types.arrays.a_composite', 'CANARY-composite-array-0161'),
  text('types.arrays.a_domain', 'CANARY-domain-array-0162'),
  uuid('types.key_uuid.id', 'ca7a5700-47ab-4c0d-9e1f-5a3b7c9d0170'),
  text('types.key_users.text_id', 'CANARY-text-key-0171'),
  exact('types.key_bigint.id', '9182736450172'),
  text('types.mandatory.m_text', 'CANARY-mandatory-0173'),
  text('types.mandatory.m_unique', 'CANARY-mandatory-unique-0174'),
  exact('types.mandatory.m_integer', '736451175'),
  exact('types.mandatory.m_date', '1910-06-22'),
  text('types.mandatory.m_checked', 'CANARY-checked-0176'),

  // 30-objects.sql
  exact('objects.ticket_seq', '9182736450201'),
  text('default definitions', 'CANARY-column-default-0202'),
  text('constraint definitions', 'CANARY-check-0203'),
  text('default definitions', 'CANARY-generated-0204'),
  text('constraint definitions', 'CANARY-exclusion-0205'),
  text('index definitions', 'CANARY-index-condition-0206'),
  text('index definitions', 'CANARY-index-expression-0207'),
  text('statistics definitions', 'CANARY-statistics-expression-0208'),
  text('partition definitions', 'CANARY-partition-bound-0209'),
  text('objects.children.extra', 'CANARY-inherited-table-0210'),
  text('objects.unlogged.value', 'CANARY-unlogged-0211'),
  text('objects.typed.value', 'CANARY-typed-table-0212'),
  text('objects.Odd "name"; DROP TABLE x; --.Cölumn, with \'é', 'CANARY-odd-name-0213'),
  text('view definitions', 'CANARY-view-0220'),
  text('objects.view_stored.origin', 'CANARY-materialized-view-0221'),
  text('function definitions', 'CANARY-argument-default-0222'),
  text('pg_proc', 'CANARY-plpgsql-body-0223'),
  text('pg_proc', 'CANARY-sql-body-0224'),
  text('function definitions', 'CANARY-parsed-body-0225'),
  text('pg_proc', 'CANARY-function-setting-0226'),
  text('pg_proc', 'CANARY-procedure-0227'),
  text('pg_aggregate', 'CANARY-aggregate-0228'),
  text('trigger definitions', 'CANARY-trigger-condition-0229'),
  text('trigger definitions', 'CANARY-trigger-argument-0230'),
  text('rule definitions', 'CANARY-rule-0231'),
  text('pg_proc', 'CANARY-event-trigger-0232'),
  text('policy definitions', 'CANARY-policy-using-0233'),
  text('policy definitions', 'CANARY-policy-check-0234'),
  text('pg_foreign_data_wrapper', 'CANARY-wrapper-option-0240'),
  text('pg_foreign_server', 'CANARY-server-option-0241'),
  text('pg_user_mapping', 'CANARY-user-mapping-0242'),
  text('pg_foreign_table', 'CANARY-foreign-table-0243'),
  exact('publication definitions', '736451244'),
  text('pg_subscription', 'CANARY-subscription-0245'),
  text('pg_largeobject', 'CANARY-large-object-0246'),
  text('pg_db_role_setting', 'CANARY-database-setting-0247'),
  text('pg_db_role_setting', 'CANARY-role-setting-0248'),
  text('pg_shdescription', 'CANARY-comment-database-0260'),
  text('pg_description', 'CANARY-comment-schema-0261'),
  text('pg_description', 'CANARY-comment-table-0262'),
  text('pg_description', 'CANARY-comment-column-0263'),
  text('pg_description', 'CANARY-comment-constraint-0264'),
  text('pg_description', 'CANARY-comment-index-0265'),
  text('pg_description', 'CANARY-comment-sequence-0266'),
  text('pg_description', 'CANARY-comment-view-0267'),
  text('pg_description', 'CANARY-comment-stored-view-0268'),
  text('pg_description', 'CANARY-comment-function-0269'),
  text('pg_description', 'CANARY-comment-trigger-0270'),
  text('pg_description', 'CANARY-comment-policy-0271'),
  text('pg_description', 'CANARY-comment-type-0272'),
  text('pg_description', 'CANARY-comment-domain-0273'),
  text('pg_description', 'CANARY-comment-extension-0274'),
  text('pg_description', 'CANARY-comment-server-0275'),
  text('pg_description', 'CANARY-comment-event-trigger-0276'),
  text('pg_description', 'CANARY-comment-publication-0277'),
  text('pg_description', 'CANARY-comment-subscription-0278'),
  text('pg_description', 'CANARY-comment-large-object-0279'),
  text('pg_shdescription', 'CANARY-comment-role-0280'),
  text('pg_description', 'CANARY-comment-statistics-0281'),

  // 40-newer-versions.sql
  text('default definitions', 'CANARY-virtual-column-0301', 18),
  text('since_18.virtual_columns.first', 'CANARY-virtual-input-0302', 18),
  text('since_18.discounts.sku', 'CANARY-period-key-0303', 18),
];

/** Types with too few values to recognise one. A leak in such a column can't be seen this way. */
export const NOT_SEARCHABLE: Readonly<Record<string, string>> = {
  'types.scalars.c_boolean': 'two possible values',
  'types.scalars.c_internal_char': 'one character',
  'types.scalars.c_smallint': 'at most five digits, which appear by chance',
  'types.key_smallint.id': 'at most five digits, which appear by chance',
};

export const canariesFor = (major: number): Canary[] =>
  CANARIES.filter(({ since }) => since === undefined || since <= major);
