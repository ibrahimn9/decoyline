import { startCopiesServer, testedMajors, urlFor, withClient } from '@decoyline/testing';
import type { TestCopies } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { builderOf, CopiesServer, randomName, readLocale } from '../src/master/server.ts';
import { removeMaster } from '../src/refresh.ts';

describe.each(testedMajors())('the copies server on PostgreSQL %i', (major) => {
  let copies: TestCopies;
  let server: CopiesServer;

  beforeAll(async () => {
    copies = await startCopiesServer(major);
    server = await CopiesServer.open(copies.workerUrl);
    await server.prepare(major);
  });
  afterAll(async () => {
    await server.close();
    await copies.stop();
  });

  const admin = async (text: string) =>
    withClient(copies.adminUrl, async (client) => {
      return (await client.query<Record<string, unknown>>(text)).rows;
    });

  it('deletes a master while its builder is still working', async () => {
    const name = randomName('dl_m_');
    const locale = await withClient(copies.adminUrl, (client) => readLocale(client));
    await server.createMaster(name, locale);
    const client = await server.connectBuilder(name, await server.createBuilder(name));
    const busy = client.query('SELECT pg_sleep(300)').catch((error: unknown) => error);
    await removeMaster(server, name);
    expect(await busy).toBeInstanceOf(Error);
    await client.end().catch(() => undefined);
    expect(
      await admin(`SELECT datname FROM pg_database WHERE datname = '${name}'
                   UNION ALL SELECT rolname FROM pg_roles WHERE rolname = '${builderOf(name)}'`),
    ).toEqual([]);
    // Once more: it was cut off, and somebody finishes it.
    await removeMaster(server, name);
  });

  it('lets nobody but the builder into a master', async () => {
    const name = randomName('dl_m_');
    const locale = await withClient(copies.adminUrl, (client) => readLocale(client));
    await server.createMaster(name, locale);
    const builder = await server.createBuilder(name);
    await admin(`CREATE ROLE stranger LOGIN PASSWORD 'x'`);
    const as = (user: string, password: string, database: string) =>
      withClient(urlFor(copies.adminUrl, { user, password, database }), (client) =>
        client.query('SELECT 1'),
      );
    await expect(as('stranger', 'x', name)).rejects.toMatchObject({ code: '42501' });
    await expect(as(builder.name, builder.password, 'postgres')).rejects.toMatchObject({
      code: '42501',
    });
    await removeMaster(server, name);
  });

  it('closes, copies and deletes a master while PostgreSQL is cleaning it up', async () => {
    const name = randomName('dl_m_');
    const locale = await withClient(copies.adminUrl, (client) => readLocale(client));
    await server.createMaster(name, locale);
    await server.createBuilder(name);
    const cleaners = () =>
      admin(`SELECT pid FROM pg_stat_activity
             WHERE datname = '${name}' AND backend_type = 'autovacuum worker'`);
    const untilCleaning = () =>
      expect.poll(cleaners, { timeout: 30_000, interval: 100 }).toHaveLength(1);
    await admin(`ALTER SYSTEM SET autovacuum_naptime = '1s'`);
    await admin('SELECT pg_reload_conf()');
    try {
      // So slow that it's surely still at work when the master is closed.
      await withClient(urlFor(copies.adminUrl, { database: name }), async (client) => {
        await client.query(
          `CREATE TABLE big (id integer, filler text) WITH (autovacuum_vacuum_threshold = 1,
             autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_cost_delay = 100,
             autovacuum_vacuum_cost_limit = 1)`,
        );
        await client.query(
          `INSERT INTO big SELECT n, repeat('x', 500) FROM generate_series(1, 20000) n`,
        );
        await client.query('DELETE FROM big WHERE id % 2 = 0');
      });
      await untilCleaning();
      await server.sealMaster(name);
      await untilCleaning();
      const copy = { database: randomName('dl_c_'), login: randomName('dl_u_') };
      await server.cloneMaster(name, copy, null);
      await server.placeCopy(copy);
      await server.dropCopy(copy);
      await untilCleaning();
      await removeMaster(server, name);
      expect(await server.hasDatabase(name)).toBe(false);
    } finally {
      await admin('ALTER SYSTEM RESET autovacuum_naptime');
      await admin('SELECT pg_reload_conf()');
    }
  });
});
