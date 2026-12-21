import { sourceNumbers } from '@decoyline/db';
import type { Pool } from '@decoyline/db';
import { CopiesServer } from '@decoyline/engine/copies';
import type { RefreshStep } from '@decoyline/engine/refresh';
import { answersWithin, Counter, Gauge, Histogram } from '@decoyline/runtime';
import type { Logger, Registry } from '@decoyline/runtime';

/** From a tenth of a second to an hour: a step can be either. */
const SECONDS = [0.1, 0.5, 1, 5, 15, 60, 180, 600, 1_200, 1_800, 3_600];
/** Less than Prometheus waits by default, 10 seconds: an unreachable server must not hide the rest. */
const LOOK_WITHIN_MS = 5_000;

type Result = 'released' | 'failed' | 'cancelled';

export interface Followed {
  step: (step: RefreshStep) => void;
  /** Rows of one table so far. */
  rows: (table: string, rows: number) => void;
  end: () => void;
}

/**
 * What an operator watches (HLD §8). A label is a step, a state or the id of a source, never a
 * name or a value (NFR-OPS-02). Counts per source are read from our database when somebody asks,
 * so a restart of the worker doesn't lose them.
 */
export class WorkerMetrics {
  readonly #steps: Histogram<'step'>;
  readonly #connected: Histogram;
  readonly #rows: Counter;

  constructor(registry: Registry) {
    const registers = [registry];
    this.#steps = new Histogram({
      name: 'decoyline_refresh_step_seconds',
      help: 'How long each step of a refresh took',
      labelNames: ['step'],
      buckets: SECONDS,
      registers,
    });
    this.#connected = new Histogram({
      name: 'decoyline_source_connected_seconds',
      help: 'How long a refresh kept its connection to production',
      buckets: SECONDS,
      registers,
    });
    this.#rows = new Counter({
      name: 'decoyline_rows_copied_total',
      help: 'Rows masked and written to a master',
      registers,
    });
  }

  /** Follows one refresh. `clock` gives milliseconds. */
  follow(clock: () => number = () => performance.now()): Followed {
    let current: { step: RefreshStep; since: number } | null = null;
    let connectedAt: number | null = null;
    const counted = new Map<string, number>();
    const finishStep = (now: number) => {
      if (current) this.#steps.observe({ step: current.step }, (now - current.since) / 1000);
      current = null;
    };
    const disconnect = (now: number) => {
      if (connectedAt !== null) this.#connected.observe((now - connectedAt) / 1000);
      connectedAt = null;
    };
    return {
      step: (step) => {
        const now = clock();
        finishStep(now);
        if (step === 'connect') connectedAt = now;
        // Everything that needs the source is done before the indexes are built (LLD 5 §1).
        if (step === 'build') disconnect(now);
        current = { step, since: now };
      },
      rows: (table, rows) => {
        this.#rows.inc(Math.max(0, rows - (counted.get(table) ?? 0)));
        counted.set(table, rows);
      },
      end: () => {
        const now = clock();
        finishStep(now);
        disconnect(now);
      },
    };
  }
}

export interface StateOptions {
  pool: Pool;
  copiesUrl: string;
  diskBytes: number;
  logger: Logger;
}

/** The state of each source and the disk of the copies server, read when the answer is called. */
export function watchState(
  registry: Registry,
  { pool, copiesUrl, diskBytes, logger }: StateOptions,
): () => Promise<void> {
  const registers = [registry];
  const perSource = (name: string, help: string) =>
    new Gauge({ name, help, labelNames: ['source'], registers });
  const waiting = new Gauge({
    name: 'decoyline_waiting_decisions',
    help: 'Columns and definitions that wait for a reviewer',
    labelNames: ['source', 'kind'],
    registers,
  });
  const releasedAt = perSource(
    'decoyline_last_release_timestamp_seconds',
    'When the latest released master was finished',
  );
  const dataAsOf = perSource(
    'decoyline_master_data_timestamp_seconds',
    'The moment of production that the latest released master shows',
  );
  const refreshes = new Counter({
    name: 'decoyline_refreshes_total',
    help: 'Refreshes that ended',
    labelNames: ['source', 'result'],
    registers,
  });
  const checks = new Counter({
    name: 'decoyline_leak_checks_total',
    help: 'Leak checks that ended',
    labelNames: ['source', 'result'],
    registers,
  });
  const copies = new Gauge({
    name: 'decoyline_copies',
    help: 'Copies that exist or are being made',
    labelNames: ['source', 'state'],
    registers,
  });
  const ofSources = [waiting, releasedAt, dataAsOf, refreshes, checks, copies];
  const used = new Gauge({
    name: 'decoyline_copies_disk_used_bytes',
    help: 'Room used by masters, copies and the transaction log of the copies server',
    registers,
  });
  new Gauge({
    name: 'decoyline_copies_disk_size_bytes',
    help: 'Size of the disk of the copies server (COPIES_DISK_GB)',
    registers,
  }).set(diskBytes);

  const readSources = async () => {
    const sources = await sourceNumbers(pool);
    for (const metric of ofSources) metric.reset();
    for (const one of sources) {
      const source = one.id;
      waiting.set({ source, kind: 'column' }, one.waitingColumns);
      waiting.set({ source, kind: 'definition' }, one.waitingObjects);
      if (one.releasedAt !== null) releasedAt.set({ source }, one.releasedAt);
      if (one.dataAsOf !== null) dataAsOf.set({ source }, one.dataAsOf);
      const ended: Record<Result, number> = one;
      for (const result of ['released', 'failed', 'cancelled'] as const) {
        refreshes.inc({ source, result }, ended[result]);
      }
      checks.inc({ source, result: 'passed' }, one.checksPassed);
      checks.inc({ source, result: 'failed' }, one.checksFailed);
      copies.set({ source, state: 'requested' }, one.copiesRequested);
      copies.set({ source, state: 'ready' }, one.copiesReady);
      copies.set({ source, state: 'closed' }, one.copiesClosed);
    }
  };
  const readDisk = async () => {
    const server = await CopiesServer.open(copiesUrl);
    try {
      used.set((await server.space()).used);
    } finally {
      await server.close();
    }
  };
  const looked = new Gauge({
    name: 'decoyline_watch_ok',
    help: 'Whether the numbers about this part could be read: 1 or 0',
    labelNames: ['part'],
    registers,
  });

  /** What can't be read is missing from the answer: an old number would look like a new one. */
  const part = (name: string, read: () => Promise<void>, forget: () => void) => {
    let running: Promise<void> | null = null;
    let wasOk = true;
    return async () => {
      // One that hangs is waited for again, not started again.
      running ??= read()
        .catch((error: unknown) => {
          if (wasOk) logger.warn({ err: error, part: name }, 'could not read numbers for metrics');
          throw error;
        })
        .finally(() => {
          running = null;
        });
      const reading = running;
      const isOk = await answersWithin(LOOK_WITHIN_MS, () => reading);
      if (!isOk) forget();
      looked.set({ part: name }, isOk ? 1 : 0);
      wasOk = isOk;
    };
  };
  const parts = [
    part('database', readSources, () => {
      for (const metric of ofSources) metric.reset();
    }),
    part('copies_server', readDisk, () => {
      used.remove();
    }),
  ];
  return async () => {
    await Promise.all(parts.map((look) => look()));
  };
}
