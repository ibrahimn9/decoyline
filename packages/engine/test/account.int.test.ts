import { startSampleSource, testedMajors, urlFor, withClient } from '@decoyline/testing';
import type { SampleSource } from '@decoyline/testing';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { findAccountProblems } from '../src/structure/index.ts';

interface Case {
  /** What makes the account unsafe. `t` is the account, created before and dropped after. */
  setup: string;
  problem: RegExp;
  since?: number;
}

/** The privilege matrix (requirements/05): one account for each single extra right. */
const CASES: Record<string, Case> = {
  SUPERUSER: { setup: 'ALTER ROLE t SUPERUSER', problem: /^The account has SUPERUSER$/ },
  CREATEROLE: { setup: 'ALTER ROLE t CREATEROLE', problem: /has CREATEROLE/ },
  CREATEDB: { setup: 'ALTER ROLE t CREATEDB', problem: /has CREATEDB/ },
  REPLICATION: { setup: 'ALTER ROLE t REPLICATION', problem: /has REPLICATION/ },

  'INSERT on one table': {
    setup: 'GRANT INSERT ON crm.teams TO t',
    problem: /^t can INSERT table crm\.teams$/,
  },
  'UPDATE on one table': { setup: 'GRANT UPDATE ON crm.teams TO t', problem: /UPDATE table/ },
  'DELETE on one table': { setup: 'GRANT DELETE ON crm.teams TO t', problem: /DELETE table/ },
  'TRUNCATE on one table': { setup: 'GRANT TRUNCATE ON crm.teams TO t', problem: /TRUNCATE table/ },
  'TRIGGER on one table': { setup: 'GRANT TRIGGER ON crm.teams TO t', problem: /TRIGGER table/ },
  'REFERENCES on one table': {
    setup: 'GRANT REFERENCES ON crm.teams TO t',
    problem: /REFERENCES table/,
  },
  'MAINTAIN on one table': {
    setup: 'GRANT MAINTAIN ON crm.teams TO t',
    problem: /MAINTAIN table/,
    since: 17,
  },
  'UPDATE on one column': {
    setup: 'GRANT UPDATE (note) ON crm.customers TO t',
    problem: /^t can UPDATE table crm\.customers\.note$/,
  },
  'INSERT on a view': {
    setup: 'GRANT INSERT ON objects.view_plain TO t',
    problem: /INSERT table objects\.view_plain/,
  },
  'a write right on a system table': {
    setup: 'GRANT UPDATE ON pg_catalog.pg_class TO t',
    problem: /UPDATE table pg_catalog\.pg_class/,
  },
  'nextval on a sequence': {
    setup: 'GRANT USAGE ON SEQUENCE objects.ticket_seq TO t',
    problem: /USAGE sequence objects\.ticket_seq/,
  },
  'setval on a sequence': {
    setup: 'GRANT UPDATE ON SEQUENCE objects.ticket_seq TO t',
    problem: /UPDATE sequence/,
  },
  'CREATE in a schema': { setup: 'GRANT CREATE ON SCHEMA crm TO t', problem: /CREATE schema crm/ },
  'CREATE in the database': {
    setup: 'GRANT CREATE ON DATABASE shop TO t',
    problem: /CREATE database shop/,
  },
  'CREATE in a tablespace': {
    setup: 'GRANT CREATE ON TABLESPACE pg_default TO t',
    problem: /CREATE tablespace pg_default/,
  },
  'a foreign server': {
    setup: 'GRANT USAGE ON FOREIGN SERVER partner TO t',
    problem: /USAGE foreign server partner/,
  },
  'a foreign data wrapper': {
    setup: 'GRANT USAGE ON FOREIGN DATA WRAPPER partner_wrapper TO t',
    problem: /USAGE foreign data wrapper/,
  },
  'a large object': {
    setup: 'GRANT UPDATE ON LARGE OBJECT 424242 TO t',
    problem: /UPDATE large object 424242/,
  },
  'a server setting': {
    setup: 'GRANT ALTER SYSTEM ON PARAMETER work_mem TO t',
    problem: /ALTER SYSTEM parameter work_mem/,
  },
  'a reserved built-in function': {
    setup: 'GRANT EXECUTE ON FUNCTION pg_catalog.pg_read_file(text) TO t',
    problem: /EXECUTE function pg_read_file\(text\)/,
  },
  'reading, with the right to pass it on': {
    setup: 'GRANT SELECT ON crm.teams TO t WITH GRANT OPTION',
    problem: /SELECT table crm\.teams, and give that right to others/,
  },

  'a right given to everyone': {
    setup: 'GRANT INSERT ON crm.teams TO PUBLIC',
    problem: /^Everyone can INSERT table crm\.teams$/,
  },
  'a right inherited through two roles': {
    setup: `CREATE ROLE t_outer; CREATE ROLE t_inner; GRANT INSERT ON crm.teams TO t_inner;
            GRANT t_inner TO t_outer; GRANT t_outer TO t`,
    problem: /^t_inner can INSERT table crm\.teams$/,
  },
  'a right of a role it must switch to': {
    setup: `CREATE ROLE t_inner; GRANT INSERT ON crm.teams TO t_inner;
            ALTER ROLE t NOINHERIT; GRANT t_inner TO t`,
    problem: /^t_inner can INSERT table crm\.teams$/,
  },
  'membership of a superuser': {
    setup: 'CREATE ROLE t_inner SUPERUSER; GRANT t_inner TO t',
    problem: /^The account can become t_inner, which has SUPERUSER$/,
  },
  'the right to give a role to others': {
    setup: 'CREATE ROLE t_inner; GRANT t_inner TO t WITH ADMIN OPTION',
    problem: /can give t_inner to others/,
  },

  'owning a table': {
    setup: 'ALTER TABLE crm.teams OWNER TO t',
    problem: /^t owns table crm\.teams$/,
  },
  'owning a function': {
    setup: 'ALTER FUNCTION objects.f_sql() OWNER TO t',
    problem: /^t owns function objects\.f_sql\(\)$/,
  },
  'owning the database': {
    setup: 'ALTER DATABASE shop OWNER TO t',
    problem: /^t owns database shop$/,
  },

  ...Object.fromEntries(
    (
      [
        ['pg_write_all_data'],
        ['pg_execute_server_program'],
        ['pg_write_server_files'],
        ['pg_read_server_files'],
        ['pg_signal_backend'],
        ['pg_checkpoint'],
        ['pg_create_subscription', 16],
        ['pg_use_reserved_connections', 16],
        ['pg_maintain', 17],
        ['pg_signal_autovacuum_worker', 18],
      ] as [string, number?][]
    ).map(([role, since]) => [
      `membership of ${role}`,
      {
        setup: `GRANT ${role} TO t`,
        problem: new RegExp(`is a member of ${role}$`),
        ...(since === undefined ? {} : { since }),
      },
    ]),
  ),
};

describe.each(testedMajors())('the source account on PostgreSQL %i (BR-01)', (major) => {
  let source: SampleSource;

  beforeAll(async () => {
    source = await startSampleSource(major);
  });
  afterAll(async () => {
    await source.stop();
  });

  const check = (url: string) =>
    withClient(url, async (client) => {
      await client.query('SET search_path = pg_catalog');
      return findAccountProblems(client);
    });

  /** Runs `work` with a fresh reading account `t`, and removes every trace of it afterwards. */
  async function withAccount<T>(work: (admin: pg.Client, url: string) => Promise<T>): Promise<T> {
    return withClient(source.adminUrl, async (admin) => {
      await admin.query("CREATE ROLE t LOGIN PASSWORD 'x'; GRANT pg_read_all_data TO t");
      try {
        return await work(admin, urlFor(source.adminUrl, { user: 't', password: 'x' }));
      } finally {
        await admin.query('REVOKE INSERT ON crm.teams FROM PUBLIC');
        for (const role of ['t', 't_outer', 't_inner']) {
          const { rowCount } = await admin.query('SELECT FROM pg_roles WHERE rolname = $1', [role]);
          if (rowCount === 0) continue;
          await admin.query(REMOVE[role] ?? '');
        }
      }
    });
  }

  it('accepts the account the setup screen suggests', async () => {
    expect(await check(source.readerUrl)).toEqual([]);
  });

  it('accepts an account with SELECT on a few tables, and one that watches statistics', async () => {
    await withAccount(async (admin, url) => {
      await admin.query(`REVOKE pg_read_all_data FROM t; GRANT USAGE ON SCHEMA crm TO t;
        GRANT SELECT ON crm.teams TO t; GRANT SELECT (id) ON crm.customers TO t; GRANT pg_monitor TO t`);
      expect(await check(url)).toEqual([]);
    });
  });

  const cases = Object.entries(CASES).filter(
    ([, { since }]) => since === undefined || since <= major,
  );

  it.each(cases)('refuses %s', async (_, { setup, problem }) => {
    await withAccount(async (admin, url) => {
      expect(await check(url)).toEqual([]);
      await admin.query(setup);
      const problems = await check(url);
      expect(problems.map((p) => p.problem)).toContainEqual(expect.stringMatching(problem));

      // The SQL we suggest must work: run it all, and the account is accepted.
      const fixes = problems.flatMap(({ fix }) => (fix === null ? [] : [fix]));
      if (fixes.length !== problems.length) return;
      await admin.query(fixes.join('\n'));
      expect(await check(url)).toEqual([]);
    });
  });

  it('gives a short list for an account that owns everything', async () => {
    await withAccount(async (admin, url) => {
      await admin.query('GRANT ALL ON ALL TABLES IN SCHEMA crm, sales, types, objects TO t');
      const problems = await check(url);
      expect(problems).toHaveLength(100);
    });
  });
});

/** Gives everything the role owns back to the superuser, then drops it. */
const REMOVE: Record<string, string> = {
  t: 'REASSIGN OWNED BY t TO postgres; DROP OWNED BY t; DROP ROLE t',
  t_outer: 'DROP OWNED BY t_outer; DROP ROLE t_outer',
  t_inner: 'DROP OWNED BY t_inner; DROP ROLE t_inner',
};
