import { readFile } from 'node:fs/promises';

import {
  startCopiesServer,
  startSampleSource,
  testedMajors,
  urlFor,
  withClient,
} from '@decoyline/testing';
import type { SampleSource, TestCopies } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { openCopyOf, refreshFrom } from './refresh-support.ts';
import { keepAll } from './slice-support.ts';
import { addressOf } from './support.ts';
import { CopiesServer } from '../src/master/server.ts';
import type { LinkRule } from '../src/plan/index.ts';
import { quoteIdent, sql } from '../src/sql/index.ts';

const shop = (name: string) => ({ schema: 'public', name });
const link = (
  child: string,
  childColumns: string[],
  parent: string,
  parentColumns: string[],
  more: Partial<LinkRule>,
): LinkRule => ({
  child: shop(child),
  parent: shop(parent),
  childColumns,
  parentColumns,
  onlyWhen: null,
  declared: true,
  mode: null,
  ...more,
});

describe.each(testedMajors())('links and numbers of a master on PostgreSQL %i', (major) => {
  let source: SampleSource;
  let copies: TestCopies;
  let server: CopiesServer;

  beforeAll(async () => {
    [source, copies] = await Promise.all([startSampleSource(major), startCopiesServer(major)]);
    server = await CopiesServer.open(copies.workerUrl);
    for (const name of ['links', 'hard-structure']) {
      const text = await readFile(new URL(`fixtures/${name}.sql`, import.meta.url), 'utf8');
      await withClient(source.adminUrl, (admin) =>
        admin.query(sql`CREATE DATABASE ${quoteIdent(name)}`),
      );
      await withClient(urlFor(source.adminUrl, { database: name }), (admin) => admin.query(text));
    }
  });
  afterAll(async () => {
    await server.close();
    await Promise.all([source.stop(), copies.stop()]);
  });

  const refresh = (database: string, root: string, share: number, links: LinkRule[] = []) =>
    refreshFrom({ ...addressOf(source.readerUrl), database }, server, {
      rules: { root: shop(root), share, alwaysInclude: [], links },
      decide: (found) => keepAll(found),
    });

  it('empties exactly the links that point outside the slice (BR-22)', async () => {
    const { report, plan, master } = await refresh('links', 'tenants', 25, [
      link('members', ['friend'], 'members', ['id'], { mode: 'soft' }),
      link('members', ['mentor_of', 'mentor'], 'members', ['tenant', 'id'], { mode: 'soft' }),
      link('jobs', ['tenant', 'boss'], 'members', ['tenant', 'id'], { mode: 'cut' }),
      link('remarks', ['about'], 'tenants', ['id'], {
        declared: false,
        onlyWhen: { column: 'about_type', equals: 'Tenant' },
        mode: 'cut',
      }),
    ]);
    expect(report.findings).toEqual([]);
    expect(report.leftOut).toEqual([
      {
        kind: 'foreign key',
        name: 'doubtful_tenant_fkey on public.doubtful',
        reason: "the source doesn't check it, so its rows may point nowhere",
      },
    ]);
    const emptied = plan.links.filter((one) => one.emptied > 0);
    expect(emptied.map(({ childColumns }) => childColumns.join())).toEqual([
      'friend',
      'mentor_of,mentor',
      'tenant,boss',
      'about',
    ]);
    expect(report.emptiedLinks).toEqual(
      ['jobs', 'members', 'remarks'].map((table) => ({
        table: `public.${table}`,
        count: emptied
          .filter(({ child }) => child.name === table)
          .reduce((sum, one) => sum + one.emptied, 0),
      })),
    );

    await withClient(await openCopyOf(copies, master), async (copy) => {
      const one = async (text: string) => (await copy.query<Record<string, unknown>>(text)).rows[0];
      expect(
        await one(`SELECT count(*) FILTER (WHERE tenant IS NULL)::integer AS lost,
                          count(boss)::integer AS bosses FROM jobs`),
      ).toEqual({ lost: 0, bosses: 0 });
      expect(
        await one(`SELECT count(*) FILTER (WHERE (mentor IS NULL) <> (mentor_of IS NULL))::integer
                     AS half, count(mentor) > 0 AS some, count(friend) > 0 AS friends FROM members`),
      ).toEqual({ half: 0, some: true, friends: true });
      expect(
        await one(`SELECT count(about) FILTER (WHERE about_type = 'Tenant')::integer AS cut,
                          count(about) FILTER (WHERE about_type = 'Other')::integer AS others
                   FROM remarks`),
      ).toEqual({ cut: 0, others: 150 });

      // Kept numbers: the next one is free, also for a sequence that counts down.
      expect(
        await one(`WITH new AS (
                     INSERT INTO members (tenant) SELECT min(id) FROM tenants RETURNING id, code)
                   SELECT new.id > (SELECT max(id) FROM members) AS up,
                          new.code < (SELECT min(code) FROM members) AS down FROM new`),
      ).toEqual({ up: true, down: true });
      expect(
        await one(`SELECT attnotnull AS required FROM pg_attribute
                   WHERE attrelid = 'members'::regclass AND attname = 'label'`),
      ).toEqual({ required: true });
    });
  });

  it('copies the rows of a source with structures that can’t all be copied', async () => {
    await withClient(urlFor(source.adminUrl, { database: 'hard-structure' }), (admin) =>
      admin.query(`
        INSERT INTO parents (id, plain) VALUES (1, 'x'), (2, 'y');
        INSERT INTO heirs (id, plain) VALUES (3, 'z');
        INSERT INTO children (parent_id, noted) VALUES (1, 'a'), (2, 'b');
        INSERT INTO events VALUES (1, '2024-05-05', 'w'), (2, '2026-05-05', 'v');
        INSERT INTO regions VALUES (2, 'jane@example.com', 'm');
        INSERT INTO fragile DEFAULT VALUES;
      `),
    );
    const { report, master } = await refresh('hard-structure', 'parents', 100);
    expect(report.findings.filter(({ kind }) => kind !== 'pattern')).toEqual([]);
    // It is kept without a reason, so the check is right to stop here.
    expect(report.findings.map(({ place }) => place)).toEqual(['public.regions.region']);

    await withClient(urlFor(source.adminUrl, { database: 'hard-structure' }), (admin) =>
      admin.query(`DELETE FROM regions WHERE id = 2`),
    );
    const again = await refresh('hard-structure', 'parents', 100);
    expect(again.report.findings).toEqual([]);
    expect(again.master).not.toBe(master);
    await withClient(await openCopyOf(copies, again.master), async (copy) => {
      const { rows } = await copy.query(
        `SELECT (SELECT count(*) FROM ONLY parents)::integer AS parents,
                (SELECT count(*) FROM heirs)::integer AS heirs,
                (SELECT count(*) FROM events_old)::integer AS old,
                (SELECT count(*) FROM regions)::integer AS regions,
                (SELECT count(length) FROM parents)::integer AS lengths`,
      );
      expect(rows).toEqual([{ parents: 2, heirs: 1, old: 1, regions: 0, lengths: 0 }]);
    });
  });
});
