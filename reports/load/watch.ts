// Watches a run from outside: memory and processor time of the worker, and everything the source
// sees of us. It asks the operating system and PostgreSQL, not our own code.

import { readFileSync } from 'node:fs';

import { openSession, urlFor, withClient } from '@decoyline/testing';

const READER = 'decoyline_reader';

/** One moment of the worker. */
interface Moment {
  at: number;
  /** Bytes in real memory. */
  memory: number;
  /** Seconds of processor time since it started. */
  cpu: number;
  connections: number;
  /** Connections running a query at this moment. */
  busy: number;
  /** Seconds since the oldest transaction of our account began. */
  transaction: number;
}

export interface SourceUse {
  /** The most connections of our account at one moment. */
  connections: number;
  /** Seconds of the longest single query. */
  longest: number;
  /** Seconds of the longest transaction, which holds the snapshot open. */
  transaction: number;
  /** Tables, functions, schemas and extensions that appeared or went away on the source. */
  objects: number;
  queries: number;
  /** Rows added, changed or deleted in the shop while we ran. */
  written: number;
  /** Megabytes PostgreSQL wrote to temporary files for us. */
  temporary: number;
  /** Where the time went, the slowest first. */
  slowest: { seconds: number; calls: number; text: string }[];
  /** What our connections waited for, in shares of the moments they were busy. */
  waits: Record<string, number>;
}

export interface Watched {
  moments: Moment[];
  source: SourceUse;
}

const TICKS = 100;

function readProcess(pid: number): Pick<Moment, 'memory' | 'cpu'> {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const kilobytes = Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0);
  // After the name in brackets: fields 14 and 15 are its time in user and system code.
  const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)?.split(' ') ?? [];
  return { memory: kilobytes * 1024, cpu: (Number(fields[11]) + Number(fields[12])) / TICKS };
}

const written = (url: string) =>
  withClient(url, async (client) => {
    const { rows } = await client.query<{ written: string; temporary: string }>(
      `SELECT tup_inserted + tup_updated + tup_deleted AS written, temp_bytes AS temporary
       FROM pg_stat_database WHERE datname = 'shop'`,
    );
    const { rows: objects } = await client.query<{ objects: string }>(
      `SELECT (SELECT count(*) FROM pg_class) + (SELECT count(*) FROM pg_proc)
            + (SELECT count(*) FROM pg_namespace) + (SELECT count(*) FROM pg_extension) AS objects`,
    );
    return {
      rows: Number(rows[0]?.written),
      temporary: Number(rows[0]?.temporary),
      objects: Number(objects[0]?.objects),
    };
  });

/** Watches while `work` runs. */
export async function watch<T>(
  { pid, adminUrl }: { pid: number; adminUrl: string },
  work: () => Promise<T>,
): Promise<[T, Watched]> {
  // In another database, so that looking at the shop isn't counted as using it.
  const { client, close } = await openSession(urlFor(adminUrl, { database: 'postgres' }));
  await client.query('SELECT pg_stat_statements_reset()');
  const before = await written(adminUrl);
  const moments: Moment[] = [];
  const waits: Record<string, number> = {};
  const busy: { looking: Promise<void> | null } = { looking: null };
  const look = async () => {
    const { rows } = await client.query<{ state: string | null; wait: string; open: number }>(
      `SELECT state, coalesce(wait_event_type || ':' || wait_event, 'processor') AS wait,
              coalesce(extract(epoch FROM now() - xact_start), 0)::float8 AS open
       FROM pg_stat_activity WHERE usename = $1 AND backend_type = 'client backend'`,
      [READER],
    );
    for (const { state, wait } of rows) {
      const name = state === 'active' ? wait : 'waits for the worker';
      waits[name] = (waits[name] ?? 0) + 1;
    }
    moments.push({
      at: Date.now(),
      connections: rows.length,
      busy: rows.filter(({ state }) => state === 'active').length,
      transaction: Math.max(0, ...rows.map(({ open }) => open)),
      ...readProcess(pid),
    });
  };
  const timer = setInterval(() => {
    busy.looking ??= look().finally(() => (busy.looking = null));
  }, 250);
  let answer: T;
  try {
    answer = await work();
  } finally {
    clearInterval(timer);
    await busy.looking;
  }
  const { rows: slowest } = await client.query<SourceUse['slowest'][number]>(
    `SELECT round(total_exec_time / 1000)::integer AS seconds, calls::integer,
            regexp_replace(query, '\\s+', ' ', 'g') AS text
     FROM pg_stat_statements s JOIN pg_roles r ON r.oid = s.userid AND r.rolname = $1
     ORDER BY total_exec_time DESC LIMIT 40`,
    [READER],
  );
  const { rows } = await client.query<{ longest: number; queries: number }>(
    `SELECT max(max_exec_time) / 1000 AS longest, sum(calls)::float8 AS queries
     FROM pg_stat_statements s JOIN pg_roles r ON r.oid = s.userid AND r.rolname = $1`,
    [READER],
  );
  await close();
  const after = await written(adminUrl);
  return [
    answer,
    {
      moments,
      source: {
        connections: Math.max(0, ...moments.map(({ connections }) => connections)),
        longest: rows[0]?.longest ?? 0,
        transaction: Math.max(0, ...moments.map(({ transaction }) => transaction)),
        objects: Math.abs(after.objects - before.objects),
        queries: rows[0]?.queries ?? 0,
        written: after.rows - before.rows,
        temporary: (after.temporary - before.temporary) / 1024 ** 2,
        slowest,
        waits,
      },
    },
  ];
}
