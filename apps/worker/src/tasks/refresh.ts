import {
  failRefresh,
  findSource,
  finishRefresh,
  readRuleVersion,
  recordBeat,
  recordPlan,
  recordStep,
  recordWaiting,
  startRefresh,
} from '@decoyline/db';
import type { RefreshRow } from '@decoyline/db';
import { CopiesServer, randomName } from '@decoyline/engine/copies';
import { refreshMaster } from '@decoyline/engine/refresh';
import type { RefreshResult, RefreshStep } from '@decoyline/engine/refresh';

import type { CopiesContext } from '../copies.ts';
import type { NoRoomError } from '../room.ts';
import { openRules } from '../rules.ts';
import { readSource } from './read-source.ts';
import { describeFailure, limitsOf, maskSettingsOf, openSource, tooLongFor } from '../source.ts';

/** Often enough to stop within 10 seconds of being asked to (FR-REF-04). */
const BEAT_MS = 3_000;
/** Without our database for so long, nobody can see or stop this refresh any more. */
const MOST_SILENCE_MS = 60_000;

/** Makes a new master of a source and releases it if nothing was found in it (LLD 5 §1). */
export async function refresh(
  context: CopiesContext,
  refreshId: string,
  stopping?: AbortSignal,
): Promise<void> {
  const master = randomName('dl_m_');
  const row = await startRefresh(context.pool, refreshId, master);
  if (row === undefined) {
    context.logger.info({ refresh_id: refreshId }, 'the refresh ended before it started');
    return;
  }
  await new RefreshJob(context, refreshId, master, row).run(stopping);
}

class RefreshJob {
  readonly #context: CopiesContext;
  readonly #id: string;
  readonly #master: string;
  readonly #row: RefreshRow;
  readonly #log: CopiesContext['logger'];
  readonly #stop = new AbortController();
  #progress = new Map<string, number>();
  #beating: Promise<void> | null = null;
  #heardAt = performance.now();

  constructor(context: CopiesContext, id: string, master: string, row: RefreshRow) {
    this.#context = context;
    this.#id = id;
    this.#master = master;
    this.#row = row;
    this.#log = context.logger.child({ source_id: row.sourceId, refresh_id: id });
  }

  async run(stopping: AbortSignal | undefined): Promise<void> {
    const { pool, tidy } = this.#context;
    const stop = () => {
      this.#stop.abort();
    };
    stopping?.addEventListener('abort', stop, { once: true });
    if (stopping?.aborted) stop();
    const beats = setInterval(() => {
      this.#beating ??= this.#beat().finally(() => {
        this.#beating = null;
      });
    }, BEAT_MS);
    try {
      const { report, size, plan } = await this.#make();
      if (report.passed) {
        await finishRefresh(pool, this.#id, { report, size });
        this.#log.info({ rows: plan.rows, size }, 'released a new master');
      } else {
        const found = report.findings.length;
        const message = `The leak check found ${found === 1 ? 'a problem' : `${found} problems`}, so nothing was released. Its report names the places.`;
        await failRefresh(pool, this.#id, { message, report });
        this.#log.warn({ findings: found }, 'the leak check found something');
      }
    } catch (error) {
      await this.#giveUp(error, stopping?.aborted === true);
    } finally {
      clearInterval(beats);
      stopping?.removeEventListener('abort', stop);
      await this.#beating;
      await tidy();
    }
  }

  async #make(): Promise<RefreshResult> {
    const { pool, copiesUrl, room, metrics, toolsDirectory } = this.#context;
    const { sourceId, rulesVersion } = this.#row;
    const source = await findSource(pool, sourceId);
    const stored = await readRuleVersion(pool, sourceId, rulesVersion);
    if (!source || !stored) throw new Error('the source was deleted');
    const { address, maskKey } = await openSource(this.#context, source);
    const { minutes, ...limits } = limitsOf(source);

    const server = await CopiesServer.open(copiesUrl);
    const followed = metrics.follow();
    // Counts only while the source is open: building indexes doesn't hold production back.
    const tooLong = new AbortController();
    const timer = setTimeout(() => {
      tooLong.abort();
    }, minutes * 60_000);
    const full = new AbortController();
    const stopWatching = room.watch(server, (error) => {
      full.abort(error);
    });
    let release: (() => void) | undefined;
    try {
      // Before production is read: is there any room at all?
      (await room.reserve(server, 0))();
      const signal = AbortSignal.any([this.#stop.signal, tooLong.signal, full.signal]);
      // What is new since last time waits for a decision, and is left out below (FR-SRC-05). If
      // this fails, it is written down, and so does the refresh, which says why.
      await readSource(this.#context, sourceId, signal);
      await recordWaiting(pool, this.#id);
      return await refreshMaster(
        server,
        this.#master,
        {
          address,
          rules: await openRules(this.#context, sourceId, stored),
          maskKey,
          settings: maskSettingsOf(stored),
          limits: { rows: stored.rowLimit, keys: limits.keys, fingerprints: limits.fingerprints },
          toolsDirectory,
          connections: limits.connections,
          signal,
        },
        {
          step: async (step: RefreshStep) => {
            if (step === 'build') clearTimeout(timer);
            followed.step(step);
            await recordStep(pool, this.#id, step);
            this.#log.info({ step }, 'the refresh goes on');
          },
          chosen: async (plan, keyBytes) => {
            this.#log.info({ keys: Math.round(keyBytes / 1024 ** 2) }, 'the chosen keys hold MB');
            release = await room.reserve(server, plan.bytes);
            const tables = plan.tables.map(({ schema, name, rows }) => ({
              label: `${schema}.${name}`,
              rows,
            }));
            await recordPlan(pool, this.#id, { dataAsOf: plan.dataAsOf, tables });
          },
          rows: (table, rows) => {
            this.#progress.set(table, rows);
            followed.rows(table, rows);
          },
        },
      );
    } catch (error) {
      if (this.#stop.signal.aborted) throw error;
      if (full.signal.aborted) throw full.signal.reason as NoRoomError;
      throw tooLong.signal.aborted ? tooLongFor(minutes, error) : error;
    } finally {
      followed.end();
      stopWatching();
      release?.();
      clearTimeout(timer);
      await server.close();
    }
  }

  /** Writes how far it is, and reads whether somebody wants it to stop. */
  async #beat(): Promise<void> {
    const progress = this.#progress;
    this.#progress = new Map();
    try {
      const { cancel } = await recordBeat(this.#context.pool, this.#id, progress);
      this.#heardAt = performance.now();
      if (cancel) this.#stop.abort();
    } catch (error) {
      this.#log.warn({ err: error }, 'could not write the progress of the refresh');
      if (performance.now() - this.#heardAt > MOST_SILENCE_MS) this.#stop.abort();
    }
  }

  async #giveUp(error: unknown, isStopping: boolean): Promise<void> {
    const { code, message } = describeFailure(error);
    if (code === 'internal' && !this.#stop.signal.aborted) {
      this.#log.error({ err: error }, 'the refresh failed');
    } else this.#log.warn({ code }, 'the refresh ended early');
    // Nothing is deleted here: if our database did release it, and only its answer was lost, the
    // master is in use. `tidy` looks at what the database says.
    await failRefresh(this.#context.pool, this.#id, {
      message: isStopping ? 'The worker was stopped in the middle of this refresh.' : message,
    });
  }
}
