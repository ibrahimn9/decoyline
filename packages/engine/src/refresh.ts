import type pg from 'pg';

import { checkMaster, Fingerprints } from './check/index.ts';
import type { LeakReport } from './check/index.ts';
import { TooManyOriginalsError } from './check/index.ts';
import { SliceCopier } from './copy/slice.ts';
import { CopyError } from './copy/table.ts';
import type { CopiedTable } from './copy/table.ts';
import { InvalidMaskError } from './mask/catalog.ts';
import { MaskError } from './mask/error.ts';
import type { MaskSettings } from './mask/index.ts';
import { analyze, fillViews, moveSequences, relaxEmpty, restoreRequired } from './master/build.ts';
import type { MasterPlan } from './master/build.ts';
import { runSteps } from './master/script.ts';
import { UnreadableSqlError } from './master/statements.ts';
import { CopiesError, readLocale } from './master/server.ts';
import type { Builder, CopiesServer } from './master/server.ts';
import { readStructureScript } from './master/structure.ts';
import type { StructureScript } from './master/structure.ts';
import { ToolError } from './master/tools.ts';
import { planCopy } from './plan/index.ts';
import type { Plan, PlannedCopy, SliceRules } from './plan/index.ts';
import type { SliceLimits } from './slice/index.ts';
import { qualified } from './sql/index.ts';
import { shareSnapshot, SourceError, withSource } from './structure/index.ts';
import type { LeftOutObject, SourceAddress, SourceSession } from './structure/index.ts';

/** Where a refresh is, in order (LLD 5 §1). The last one that began is named when it fails. */
export const REFRESH_STEPS = [
  'connect',
  'choose',
  'structure',
  'create',
  'load',
  'build',
  'check',
  'release',
] as const;
export type RefreshStep = (typeof REFRESH_STEPS)[number];

export interface RefreshInput {
  address: SourceAddress;
  rules: SliceRules;
  maskKey: Buffer;
  settings: MaskSettings;
  limits?: Partial<SliceLimits> & { fingerprints?: number };
  /** Has PostgreSQL's own tools, by version. */
  toolsDirectory: string;
  /** Connections to the source, all together (NFR-PRD). */
  connections?: number;
  signal?: AbortSignal | undefined;
}

export interface RefreshHooks {
  /** Awaited, so that what is recorded is never behind what is done. */
  step: (step: RefreshStep) => Promise<void>;
  /** Rows chosen in each table, before anything is copied. */
  chosen: (plan: Plan) => Promise<void>;
  /** Often: rows of one table read so far. */
  rows: (table: string, rows: number) => void;
}

export interface RefreshResult {
  plan: Plan;
  report: LeakReport;
  /** Bytes of the master. 0 if the check failed: it is gone then. */
  size: number;
}

/** The plan has problems that a person must solve first. Names and counts only. */
export class RefreshBlockedError extends Error {
  override readonly name = 'RefreshBlockedError';
  readonly plan: Plan;

  constructor(plan: Plan) {
    const [first, ...others] = plan.problems;
    const more = others.length > 0 ? ` ${others.length} more in the plan.` : '';
    super(`${first?.message ?? 'The plan has a problem.'}${more}`);
    this.plan = plan;
  }
}

/**
 * Makes one master: reads, masks, builds, checks and seals it (LLD 5 §1). If anything goes wrong,
 * or the check finds anything, the master is deleted, and other masters are never touched
 * (FR-REF-06). `master` is a fresh random name that the caller has recorded already.
 */
export async function refreshMaster(
  server: CopiesServer,
  master: string,
  input: RefreshInput,
  hooks: RefreshHooks,
): Promise<RefreshResult> {
  const job = new Refresh(server, master, input, hooks);
  let result: RefreshResult;
  try {
    result = await job.run();
  } catch (error) {
    await job.close();
    // If this fails too, the first error says more. Whoever recorded the name tries again later.
    await removeMaster(server, master).catch(() => undefined);
    throw error;
  }
  await job.close();
  if (!result.report.passed) await removeMaster(server, master);
  return result;
}

/** Deletes a master and the account that filled it. Also finishes a deletion that was cut off. */
export async function removeMaster(server: CopiesServer, master: string): Promise<void> {
  await server.dropDatabase(master);
  await server.dropBuilder(master);
}

/** Errors whose text is ours: it names steps, tables and columns, never a value (FR-REF-07). */
const OURS = [
  CopiesError,
  CopyError,
  InvalidMaskError,
  MaskError,
  RefreshBlockedError,
  SourceError,
  ToolError,
  TooManyOriginalsError,
  UnreadableSqlError,
];

/** What can be shown of an error. Null if it isn't one of ours, so it may quote a value. */
export function messageOf(error: unknown): string | null {
  if (!OURS.some((kind) => error instanceof kind)) return null;
  const { message } = error as Error;
  return message.endsWith('.') ? message : `${message}.`;
}

type Ready = NonNullable<PlannedCopy['ready']>;

interface Loaded extends Ready {
  plan: Plan;
  version: number;
  script: StructureScript;
  copied: ReadonlyMap<number, CopiedTable>;
}

/** Connections of the builder, and the order of the work. */
class Refresh {
  readonly #server: CopiesServer;
  readonly #master: string;
  readonly #input: RefreshInput;
  readonly #hooks: RefreshHooks;
  readonly #originals: Fingerprints;
  readonly #clients = new Set<pg.Client>();
  readonly #stop = new AbortController();
  readonly #signal: AbortSignal;
  #builder: Builder | null = null;

  constructor(server: CopiesServer, master: string, input: RefreshInput, hooks: RefreshHooks) {
    this.#server = server;
    this.#master = master;
    this.#input = input;
    this.#hooks = hooks;
    this.#originals = new Fingerprints(input.limits?.fingerprints);
    const { signal } = input;
    this.#signal = signal ? AbortSignal.any([signal, this.#stop.signal]) : this.#stop.signal;
    this.#signal.addEventListener('abort', () => void this.close(), { once: true });
  }

  async close(): Promise<void> {
    const clients = [...this.#clients];
    this.#clients.clear();
    await Promise.all(clients.map((client) => client.end().catch(() => undefined)));
  }

  async run(): Promise<RefreshResult> {
    await this.#step('connect');
    // Production is left as early as possible: before the slow part, which is building indexes.
    const loaded = await withSource(this.#input.address, (session) => this.#read(session), {
      signal: this.#signal,
    });
    const client = await this.#connect();
    const notes = await this.#build(client, loaded);
    const report = await this.#check(client, loaded, notes);
    if (!report.passed) return { plan: loaded.plan, report, size: 0 };

    await runSteps(client, loaded.script.last);
    await this.close();
    await this.#step('release');
    await this.#server.dropBuilder(this.#master);
    await this.#server.sealMaster(this.#master);
    return { plan: loaded.plan, report, size: await this.#server.sizeOf(this.#master) };
  }

  async #step(step: RefreshStep): Promise<void> {
    this.#signal.throwIfAborted();
    await this.#hooks.step(step);
    this.#signal.throwIfAborted();
  }

  async #connect(): Promise<pg.Client> {
    this.#signal.throwIfAborted();
    if (!this.#builder) throw new Error('the master has no builder yet');
    const client = await this.#server.connectBuilder(this.#master, this.#builder);
    this.#clients.add(client);
    return client;
  }

  /** Everything that needs the source (steps 2 to 7). */
  async #read(session: SourceSession): Promise<Loaded> {
    const { address, rules, maskKey, settings, limits, toolsDirectory } = this.#input;
    const snapshot = await shareSnapshot(session);
    await this.#server.prepare(session.version);

    await this.#step('choose');
    const { plan, ready } = await planCopy(session, rules, {
      maskKey,
      settings,
      ...(limits && { limits }),
    });
    if (!ready || plan.problems.length > 0) throw new RefreshBlockedError(plan);
    await this.#hooks.chosen(plan);

    await this.#step('structure');
    const script = await readStructureScript(
      { directory: toolsDirectory, version: session.version, signal: this.#signal },
      address,
      snapshot,
      ready.structure,
      ready.leftOut,
    );

    await this.#step('create');
    await this.#server.createMaster(this.#master, await readLocale(session.client));
    this.#builder = await this.#server.createBuilder(this.#master);
    const first = await this.#connect();
    await runSteps(first, script.before);
    await relaxEmpty(first, asMasterPlan(ready));

    await this.#step('load');
    const copied = await this.#load(session, first, snapshot, ready);
    return { ...ready, plan, version: session.version, script, copied };
  }

  /** Step 7: several connections that all see the snapshot of the first one (FR-REF-02). */
  async #load(
    session: SourceSession,
    target: pg.Client,
    snapshot: string,
    ready: Ready,
  ): Promise<ReadonlyMap<number, CopiedTable>> {
    const { address, maskKey, settings, connections = 4 } = this.#input;
    const copier = new SliceCopier(
      ready,
      {
        maskKey,
        settings,
        collect: (kind, original) => {
          this.#originals.collect(kind, original);
        },
        signal: this.#signal,
      },
      ({ schema, name }) => qualified(schema, name),
      (index, rows) => {
        this.#originals.refuseIfTooMany();
        this.#hooks.rows(ready.masks[index]?.label ?? '', rows);
      },
    );
    const failures: unknown[] = [];
    // The first failure ends the other lanes, whose own errors say nothing new.
    const lane = async (work: Promise<void>): Promise<void> => {
      try {
        await work;
      } catch (error) {
        failures.push(error);
        this.#stop.abort();
      }
    };
    const another = async (): Promise<void> => {
      const state = { isOpen: false };
      try {
        await withSource(
          address,
          async (extra) => {
            state.isOpen = true;
            await copier.run({ session: extra, target: await this.#connect() });
          },
          { signal: this.#signal, snapshot },
        );
      } catch (error) {
        // A source without a free connection is copied more slowly, and that is all.
        if (state.isOpen || !(error instanceof SourceError) || error.code !== 'unreachable')
          throw error;
      }
    };
    await Promise.all([
      lane(copier.run({ session, target })),
      ...Array.from({ length: connections - 1 }, () => lane(another())),
    ]);
    if (failures.length > 0) throw failures[0];
    return copier.copied;
  }

  /** Steps 8 and 9. Answers what the copy doesn't have because of them. */
  async #build(client: pg.Client, loaded: Loaded): Promise<LeftOutObject[]> {
    await this.#step('build');
    const plan = asMasterPlan(loaded);
    await runSteps(client, loaded.script.after);
    const required = await restoreRequired(client, plan);
    await moveSequences(client, plan);
    const views = await fillViews(client);
    await analyze(client);
    return [...required, ...views];
  }

  async #check(
    client: pg.Client,
    { plan, version, structure, prepared, masks, slice, copied, leftOut, script }: Loaded,
    notes: readonly LeftOutObject[],
  ): Promise<LeakReport> {
    await this.#step('check');
    return checkMaster(client, {
      version,
      prepared,
      masks,
      rules: this.#input.rules,
      maskKey: this.#input.maskKey,
      chosen: slice.kept.map(({ size }) => size),
      copied,
      originals: this.#originals,
      structureLeftOut: leftOut,
      leftOut: [...structure.notCopied, ...plan.leftOut, ...script.refused, ...notes],
      signal: this.#signal,
    });
  }
}

const asMasterPlan = ({ prepared, masks, leftOut }: Ready): MasterPlan => ({
  prepared,
  masks,
  leftOut,
});
