import { searchDatabase, startSampleSource, testedMajors, withClient } from '@decoyline/testing';
import type { Finding, SampleSource } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { addKeys, copyMasked, maskEverything, targetFor } from './mask-support.ts';
import type { MaskedCopy } from './mask-support.ts';
import { addressOf } from './support.ts';
import { withSource } from '../src/structure/index.ts';
import type { SliceRules } from '../src/plan/index.ts';

const RULES: Omit<SliceRules, 'columns' | 'objects'> = {
  root: { schema: 'crm', name: 'customers' },
  share: 100,
  alwaysInclude: [['873645129']],
  links: [],
};

describe.each(testedMajors())('a masked copy of the sample source on PostgreSQL %i', (major) => {
  let source: SampleSource;
  let target: string;
  let copy: MaskedCopy;

  beforeAll(async () => {
    source = await startSampleSource(major);
    target = await targetFor(source.adminUrl);
    copy = await copyInto('copy_a');
  });
  afterAll(async () => {
    await source.stop();
  });

  const copyInto = (schema: string, maskKey = Buffer.alloc(32, 7)) =>
    withSource(addressOf(source.readerUrl), (session) =>
      withClient(target, (client) =>
        copyMasked(session, client, { rules: RULES, schema, maskKey }),
      ),
    );
  const foundIn = async (schema: string): Promise<Finding[]> =>
    (await withClient(target, (admin) => searchDatabase(admin))).filter(({ place }) =>
      place.startsWith(`${schema}.`),
    );
  const query = async (text: string) =>
    (await withClient(target, (admin) => admin.query<Record<string, unknown>>(text))).rows;
  const placeOf = (name: string) =>
    `copy_a.t${copy.prepared.tables.findIndex((table) => table.name === name)}`;

  it('holds every row and no canary (NFR-SAF-01)', async () => {
    const rows = copy.copied.map((table) => table.rows);
    expect(rows).toEqual(copy.slice.kept.map(({ size }) => size));
    expect(rows.reduce((sum, n) => sum + n, 0)).toBeGreaterThan(3_000);
    expect(await foundIn('copy_a')).toEqual([]);
  });

  it('has only valid links and no repeated key (FR-MSK-03, FR-MSK-04)', async () => {
    const links = await withClient(target, (admin) => addKeys(admin, copy));
    expect(links).toBeGreaterThan(10);
  });

  it('is the same again with the same key, and all new with another (NFR-COR-02, FR-MSK-09)', async () => {
    await copyInto('copy_b');
    await copyInto('copy_c', Buffer.alloc(32, 8));
    const index = copy.prepared.tables.findIndex(({ name }) => name === 'customers');
    for (const [at, table] of copy.prepared.tables.entries()) {
      const [difference] = await query(
        `SELECT count(*)::integer AS n FROM
           (SELECT t::text FROM copy_a.t${at} t EXCEPT ALL SELECT t::text FROM copy_b.t${at} t) d`,
      );
      expect([table.name, difference?.n]).toEqual([table.name, 0]);
    }
    const [same] = await query(
      `SELECT count(*) FILTER (WHERE a.id = c.id)::integer AS ids,
              count(*) FILTER (WHERE a.email = c.email)::integer AS emails
       FROM copy_a.t${index} a, copy_c.t${index} c`,
    );
    expect(same).toEqual({ ids: 0, emails: 0 });
  });

  it('keeps what makes the data useful', async () => {
    const customers = placeOf('customers');
    const [shape] = await query(
      `SELECT count(DISTINCT full_name) > 250 AS names, count(phone)::integer AS phones,
              bool_and(email LIKE '%@example.com') AS emails,
              bool_and(phone ~ '^\\+33 [1-6] \\d\\d \\d\\d \\d\\d \\d\\d$') AS layout,
              bool_and(id >= 2 ^ 30) AS ids, count(*) FILTER (WHERE profile ? 'newsletter')::integer AS json,
              count(note)::integer AS notes
       FROM ${customers}`,
    );
    expect(shape).toMatchObject({ names: true, emails: true, layout: true, ids: true });
    expect(shape?.json).toBe(300);
    expect(shape?.phones).toBe(301);
    expect(shape?.notes).toBe(61);
    const [born] = await query(
      `SELECT max(abs(c.birth_date - s.birth_date)) AS most FROM
         (SELECT birth_date, row_number() OVER (ORDER BY birth_date) n FROM ${customers}) c
         JOIN (SELECT birth_date, row_number() OVER (ORDER BY birth_date) n FROM crm.customers) s USING (n)`,
    );
    expect(Number(born?.most)).toBeGreaterThan(0);
    expect(Number(born?.most)).toBeLessThanOrEqual(90);
  });

  it('leaves out what nobody decided about, without reading it (ADR-008)', async () => {
    const all = await withSource(addressOf(source.readerUrl), (session) =>
      withClient(target, (client) =>
        copyMasked(session, client, {
          rules: RULES,
          schema: 'copy_d',
          decide: (found) => {
            const rules = maskEverything(found);
            for (const id of rules.keys()) {
              if (/"(full_name|phone|profile|iban)"/.test(id)) rules.delete(id);
            }
            return rules;
          },
        }),
      ),
    );
    const index = all.prepared.tables.findIndex(({ name }) => name === 'customers');
    const [row] = await query(
      `SELECT count(*)::integer AS n, count(phone)::integer AS phones,
              bool_and(full_name = '' AND profile = '{}') AS blank FROM copy_d.t${index}`,
    );
    expect(row).toEqual({ n: 301, phones: 0, blank: true });
  });
});
