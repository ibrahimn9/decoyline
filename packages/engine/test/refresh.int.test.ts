import {
  searchDatabase,
  searchText,
  startCopiesServer,
  startSampleSource,
  testedMajors,
  withClient,
} from '@decoyline/testing';
import type { SampleSource, TestCopies } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { openCopyOf, refreshFrom } from './refresh-support.ts';
import { addressOf } from './support.ts';
import { CopiesServer } from '../src/master/server.ts';
import type { SliceRules } from '../src/plan/index.ts';

const RULES: Omit<SliceRules, 'columns' | 'objects'> = {
  root: { schema: 'crm', name: 'customers' },
  share: 10,
  alwaysInclude: [['873645129']],
  links: [],
};

describe.each(testedMajors())('a refresh of the sample source on PostgreSQL %i', (major) => {
  let source: SampleSource;
  let copies: TestCopies;
  let server: CopiesServer;

  beforeAll(async () => {
    [source, copies] = await Promise.all([startSampleSource(major), startCopiesServer(major)]);
    server = await CopiesServer.open(copies.workerUrl);
  });
  afterAll(async () => {
    await server.close();
    await Promise.all([source.stop(), copies.stop()]);
  });

  const admin = async (text: string, url = copies.adminUrl) =>
    withClient(url, async (client) => {
      return (await client.query<Record<string, unknown>>(text)).rows;
    });
  const leftBehind = () =>
    admin(`SELECT datname::text AS name FROM pg_database WHERE datname ~ '^dl_'
           UNION ALL SELECT rolname::text FROM pg_roles WHERE rolname ~ '^dl_[bu]_'`);
  it('makes a master without a canary, with every row and link (NFR-SAF-01)', async () => {
    const result = await refreshFrom(addressOf(source.readerUrl), server, { rules: RULES });
    const { report, plan, steps, master } = result;
    expect(report.findings).toEqual([]);
    expect(report.passed).toBe(true);
    expect(report.rows).toBe(plan.rows);
    expect(report.values).toBeGreaterThan(500);
    expect(report.originals.searched).toBeGreaterThan(200);
    expect(steps).toEqual([
      'connect',
      'choose',
      'structure',
      'create',
      'load',
      'build',
      'check',
      'release',
    ]);
    const chosen = plan.tables.filter(({ rows }) => rows > 0);
    expect(new Map(chosen.map(({ schema, name, rows }) => [`${schema}.${name}`, rows]))).toEqual(
      result.progress,
    );
    expect(report.emptiedLinks.reduce((sum, { count }) => sum + count, 0)).toBe(
      plan.links.reduce((sum, { emptied }) => sum + emptied, 0),
    );

    expect(
      await admin(`SELECT datallowconn, datistemplate FROM pg_database
                        WHERE datname = '${master}'`),
    ).toEqual([{ datallowconn: false, datistemplate: true }]);
    expect(await leftBehind()).toEqual([{ name: master }]);
    const url = await openCopyOf(copies, master);
    expect(await withClient(url, (client) => searchDatabase(client))).toEqual([]);
    expect(searchText(JSON.stringify(result.report), 'report')).toEqual([]);
    expect(searchText(await copies.logs(), 'log of the copies server')).toEqual([]);
    expect(await admin('SELECT FROM pg_constraint WHERE NOT convalidated', url)).toEqual([]);
    // BR-32: new rows start from 1 and never meet an old one.
    const added = await admin(
      `INSERT INTO crm.customers (full_name, email, created_at) SELECT 'new', 'new' || i || '@x.io', now()
       FROM generate_series(1, 3) i RETURNING id`,
      url,
    );
    expect(added.map(({ id }) => id)).toEqual([1, 2, 3]);
  });

  it('leaves nothing behind when it stops, whatever the step (FR-REF-06)', async () => {
    const before = await leftBehind();
    for (const stopAt of ['create', 'load', 'build', 'check', 'release'] as const) {
      const stop = new AbortController();
      const work = refreshFrom(addressOf(source.readerUrl), server, {
        rules: RULES,
        signal: stop.signal,
        at: (step) => {
          if (step === stopAt) stop.abort(new Error(`stopped at ${step}`));
        },
      });
      await expect(work).rejects.toThrow(`stopped at ${stopAt}`);
      expect(await leftBehind()).toEqual(before);
    }
  });
});
