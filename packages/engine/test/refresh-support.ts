import { PG_TOOLS, urlFor, withClient } from '@decoyline/testing';
import type { TestCopies } from '@decoyline/testing';

import { FRANCE, MASK_KEY, maskEverything } from './mask-support.ts';
import { discover } from '../src/discover.ts';
import type { Discovery } from '../src/discover.ts';
import type { ColumnRule, MaskSettings } from '../src/mask/index.ts';
import { randomName } from '../src/master/server.ts';
import type { CopiesServer } from '../src/master/server.ts';
import type { ObjectRules, SliceRules } from '../src/plan/index.ts';
import { refreshMaster } from '../src/refresh.ts';
import type { RefreshResult, RefreshStep } from '../src/refresh.ts';
import { quoteIdent, sql } from '../src/sql/index.ts';
import { withSource } from '../src/structure/index.ts';
import type { SourceAddress } from '../src/structure/index.ts';

export interface RefreshOptions {
  rules: Omit<SliceRules, 'columns' | 'objects'>;
  decide?: (found: Discovery) => Map<string, ColumnRule>;
  objects?: ObjectRules;
  settings?: MaskSettings;
  /** Before each step, with the name of the master. */
  at?: (step: RefreshStep, master: string) => Promise<void> | void;
  signal?: AbortSignal;
  fingerprints?: number;
}

/** Looks at the source, decides about every column and makes a master. */
export async function refreshFrom(
  address: SourceAddress,
  server: CopiesServer,
  { rules, decide = maskEverything, objects = new Map(), ...options }: RefreshOptions,
): Promise<
  RefreshResult & { master: string; steps: RefreshStep[]; progress: Map<string, number> }
> {
  const found = await withSource(address, (session) =>
    discover(session, { fingerprintKey: MASK_KEY, today: '2026-12-20' }),
  );
  const master = randomName('dl_m_');
  const steps: RefreshStep[] = [];
  const progress = new Map<string, number>();
  const result = await refreshMaster(
    server,
    master,
    {
      address,
      rules: { ...rules, columns: decide(found), objects },
      maskKey: MASK_KEY,
      settings: options.settings ?? FRANCE,
      toolsDirectory: PG_TOOLS,
      signal: options.signal,
      ...(options.fingerprints && { limits: { fingerprints: options.fingerprints } }),
    },
    {
      step: async (step) => {
        steps.push(step);
        await options.at?.(step, master);
      },
      chosen: () => Promise.resolve(),
      rows: (table, rows) => void progress.set(table, rows),
    },
  );
  return { ...result, master, steps, progress };
}

/** Nobody may open a master, so a test opens a copy of it. Answers its address. */
export async function openCopyOf({ adminUrl }: TestCopies, master: string): Promise<string> {
  const name = master.replace('dl_m_', 'opened_');
  await withClient(adminUrl, async (admin) => {
    await admin.query(sql`CREATE DATABASE ${quoteIdent(name)} TEMPLATE ${quoteIdent(master)}`);
    await admin.query(sql`REVOKE ALL ON DATABASE ${quoteIdent(name)} FROM PUBLIC`);
  });
  return urlFor(adminUrl, { database: name });
}
