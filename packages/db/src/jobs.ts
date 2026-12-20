import { setTimeout as sleep } from 'node:timers/promises';

import { Logger, run, runMigrations } from 'graphile-worker';
import type { LogFunctionFactory, Runner, TaskList } from 'graphile-worker';
import pg from 'pg';

/** graphile-worker's own tables, installed as our owner so that the worker can't change them. */
export async function installJobQueue(url: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  pool.on('error', () => undefined);
  // Sent before any other query of this connection.
  pool.on('connect', (connection) => {
    void connection.query('SET ROLE decoyline_owner');
  });
  try {
    await runMigrations({ pgPool: pool, logger: new Logger(() => () => undefined) });
  } finally {
    await pool.end();
  }
}

/**
 * Given again on every run, because an upgrade of graphile-worker can add tables. It turns on
 * row-level security without a policy, which would hide every job from the worker.
 */
export const JOB_QUEUE_RIGHTS = `
  GRANT USAGE ON SCHEMA graphile_worker TO decoyline_worker;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA graphile_worker TO decoyline_worker;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA graphile_worker TO decoyline_worker;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA graphile_worker FROM PUBLIC;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA graphile_worker TO decoyline_worker;
  DO $$
  DECLARE
    job_table regclass;
  BEGIN
    FOR job_table IN
      SELECT c.oid FROM pg_class c
      WHERE c.relnamespace = 'graphile_worker'::regnamespace AND c.relkind = 'r'
        AND c.relrowsecurity
        AND NOT EXISTS (SELECT FROM pg_policy p
                        WHERE p.polrelid = c.oid AND p.polname = 'decoyline_worker')
    LOOP
      EXECUTE format('CREATE POLICY decoyline_worker ON %s TO decoyline_worker
                      USING (true) WITH CHECK (true)', job_table);
    END LOOP;
  END $$`;

export interface JobRunnerOptions {
  pool: pg.Pool;
  tasks: TaskList;
  /** Receives graphile-worker's own messages, without their details: those can hold a payload. */
  log: (level: 'error' | 'warn' | 'info' | 'debug', message: string) => void;
  concurrency: number;
  /** How long a job may finish after `stop()`, before its signal is aborted. */
  stopWithinMs?: number;
}

export async function runJobs(options: JobRunnerOptions): Promise<Runner> {
  const factory: LogFunctionFactory = () => (level, message) => {
    options.log(level === 'warning' ? 'warn' : level, message);
  };
  return run({
    pgPool: options.pool,
    taskList: options.tasks,
    concurrency: options.concurrency,
    noHandleSignals: true,
    logger: new Logger(factory),
    ...(options.stopWithinMs === undefined
      ? {}
      : { preset: { worker: { gracefulShutdownAbortTimeout: options.stopWithinMs } } }),
  });
}

/** Any number that nothing else of ours uses. */
const SEAT = 5_318_008_025;

export interface SeatOptions {
  /** Called once if another worker has it. */
  onWait: () => void;
  /** The connection is lost: another worker may start now, so this one must stop. */
  onLost: () => void;
}

/**
 * One worker at a time (ADR-025). PostgreSQL gives the lock to one connection and takes it back
 * when that connection ends, also when the process was killed. Answers how to give it up.
 */
export async function takeWorkerSeat(
  pool: pg.Pool,
  { onWait, onLost }: SeatOptions,
): Promise<() => Promise<void>> {
  const client = new pg.Client({ ...pool.options, keepAlive: true });
  let isOurs = false;
  const lost = () => {
    if (!isOurs) return;
    isOurs = false;
    onLost();
  };
  client.on('error', lost);
  client.on('end', lost);
  await client.connect();
  for (let attempt = 0; ; attempt += 1) {
    const { rows } = await client.query<{ taken: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS taken',
      [SEAT],
    );
    if (rows[0]?.taken) break;
    if (attempt === 0) onWait();
    await sleep(1_000);
  }
  isOurs = true;
  return async () => {
    isOurs = false;
    await client.end().catch(() => undefined);
  };
}

/**
 * A worker that was killed leaves its jobs locked, for four hours. Only whoever has the seat may
 * call this: then every lock is a dead worker's.
 */
export async function unlockJobs(pool: pg.Pool): Promise<void> {
  await pool.query(
    `SELECT graphile_worker.force_unlock_workers(ARRAY(
       SELECT locked_by FROM graphile_worker._private_jobs WHERE locked_by IS NOT NULL
       UNION SELECT locked_by FROM graphile_worker._private_job_queues WHERE locked_by IS NOT NULL))`,
  );
}

/** Asks the worker to read a source. Asking twice before it starts is one reading. */
export async function requestSourceRead(pool: pg.Pool, sourceId: string): Promise<void> {
  await pool.query('SELECT request_source_read($1)', [sourceId]);
}
