import {
  checkQuerySchema,
  checkReportSchema,
  idSchema,
  pageQuerySchema,
  pageSchema,
  refreshDetailSchema,
  refreshSchema,
  waitQuerySchema,
  withdrawnSchema,
  withdrawSchema,
} from '@decoyline/contracts';
import type { CheckReport, Refresh, RefreshDetail } from '@decoyline/contracts';
import {
  cancelRefresh,
  findCheck,
  findRefresh,
  listRefreshes,
  RequestError,
  requestRefresh,
  withdrawRefresh,
} from '@decoyline/db';
import type { CheckRow, RefreshListed, RefreshTableRow } from '@decoyline/db';
import { z } from 'zod';

import { endpoint } from '../http/endpoint.ts';
import type { Deps } from '../http/endpoint.ts';
import { notFound, ProblemError } from '../http/problem.ts';
import { settled } from '../http/wait.ts';
import { personOf } from './session.ts';

const byId = z.strictObject({ id: idSchema });

const iso = (time: Date | null) => time?.toISOString() ?? null;

const toRefresh = (row: RefreshListed): Refresh => ({
  id: row.id,
  source_id: row.sourceId,
  state: row.state as Refresh['state'],
  step: row.step,
  rules_version: row.rulesVersion,
  data_as_of: iso(row.dataAsOf),
  size_bytes: row.sizeBytes,
  waiting_columns: row.waitingColumns,
  started_by: row.startedBy,
  token_id: row.tokenId,
  starter_name: row.starterName,
  created_at: row.createdAt.toISOString(),
  finished_at: iso(row.finishedAt),
  error: row.errorMessage === null ? null : { step: row.errorStep, message: row.errorMessage },
  cancel_requested: row.cancelRequested,
  withdrawn_reason: row.withdrawnReason,
  check_passed: row.checkPassed,
  rows: row.rows,
});

const toDetail = (row: RefreshListed & { tables: RefreshTableRow[] }): RefreshDetail => ({
  ...toRefresh(row),
  tables: row.tables.map((table) => ({
    table: table.table,
    rows_chosen: table.rowsChosen,
    rows_read: table.rowsRead,
    rows_loaded: table.rowsLoaded,
    links_emptied: table.linksEmptied,
  })),
});

/** The engine's report, in the API's spelling. It holds places and counts, never a value. */
const toReport = (refreshId: string, { report, passed, createdAt }: CheckRow): CheckReport => ({
  refresh_id: refreshId,
  passed,
  checked_at: createdAt.toISOString(),
  findings: report.findings.map(({ kind, place, message, count }) => ({
    kind,
    place,
    message,
    count,
  })),
  columns: {
    masked: report.columns.masked,
    kept: report.columns.kept,
    left_out: report.columns.leftOut,
    computed: report.columns.computed,
  },
  rows: report.rows,
  values: report.values,
  originals: {
    fingerprints: report.originals.fingerprints,
    searched: report.originals.searched,
    short: report.originals.short,
    common: report.originals.common,
  },
  allowed: report.allowed.map(({ place, count }) => ({ place, count })),
  notes: report.notes,
  json_losses: report.jsonLosses.map(({ place, values, keys }) => ({ place, values, keys })),
  emptied_links: report.emptiedLinks.map(({ table, count }) => ({ table, count })),
  left_out: report.leftOut.map(({ kind, name, reason }) => ({ kind, name, reason })),
  limits: report.limits,
});

async function detailOf(deps: Deps, refreshId: string): Promise<RefreshDetail> {
  const found = await findRefresh(deps.pool, refreshId);
  if (!found) throw notFound();
  return toDetail(found);
}

export const refreshEndpoints = [
  endpoint({
    method: 'POST',
    path: '/v1/sources/:id/refreshes',
    summary: 'Start a refresh',
    access: 'reviewer',
    token: true,
    scope: 'source',
    params: byId,
    query: waitQuerySchema,
    answer: refreshDetailSchema,
    status: 202,
    handle: async ({ deps, query, caller, sourceId }) => {
      const id = await requestRefresh(deps.pool, {
        sourceId: sourceId ?? '',
        personId: caller?.kind === 'person' ? caller.personId : null,
        tokenId: caller?.kind === 'token' ? caller.tokenId : null,
      });
      const row = await settled(
        query.wait,
        () => findRefresh(deps.pool, id),
        ({ state }) => ['queued', 'reading', 'building', 'checking'].includes(state),
      );
      return toDetail(row);
    },
  }),
  endpoint({
    method: 'GET',
    path: '/v1/sources/:id/refreshes',
    summary: 'List refreshes, the newest first',
    access: 'developer',
    token: true,
    scope: 'source',
    params: byId,
    query: pageQuerySchema,
    answer: pageSchema(refreshSchema),
    handle: async ({ deps, query, sourceId }) => {
      const page = await listRefreshes(deps.pool, sourceId ?? '', query);
      return { items: page.items.map(toRefresh), next: page.next };
    },
  }),
  endpoint({
    method: 'GET',
    path: '/v1/refreshes/:id',
    summary: 'State, step and progress',
    access: 'developer',
    token: true,
    scope: 'refresh',
    params: byId,
    answer: refreshDetailSchema,
    handle: ({ deps, params }) => detailOf(deps, params.id),
  }),
  endpoint({
    method: 'POST',
    path: '/v1/refreshes/:id/cancel',
    summary: 'Cancel a refresh that waits or runs',
    access: 'reviewer',
    scope: 'refresh',
    params: byId,
    answer: refreshDetailSchema,
    status: 202,
    handle: async ({ deps, params, caller, sourceId }) => {
      await cancelRefresh(
        deps.pool,
        { sourceId: sourceId ?? '', personId: personOf(caller).personId },
        params.id,
      );
      return detailOf(deps, params.id);
    },
  }),
  endpoint({
    method: 'GET',
    path: '/v1/refreshes/:id/check',
    summary: 'Leak check report; ?download=1 for a file',
    access: 'developer',
    token: true,
    scope: 'refresh',
    params: byId,
    query: checkQuerySchema,
    answer: checkReportSchema,
    handle: async ({ deps, params, query, download }) => {
      const found = await findCheck(deps.pool, params.id);
      if (!found) {
        throw new ProblemError('not_found', 'The leak check of this refresh hasn’t run.');
      }
      if (query.download === '1') download(`decoyline-check-${params.id}.json`);
      return toReport(params.id, found);
    },
  }),
  endpoint({
    method: 'POST',
    path: '/v1/refreshes/:id/withdraw',
    summary: 'Close its copies and delete its master; needs a reason',
    access: 'reviewer',
    scope: 'refresh',
    params: byId,
    body: withdrawSchema,
    answer: withdrawnSchema,
    status: 202,
    handle: async ({ deps, params, body, caller, sourceId }) => {
      try {
        const { closed } = await withdrawRefresh(
          deps.pool,
          { sourceId: sourceId ?? '', personId: personOf(caller).personId },
          params.id,
          body.reason,
        );
        return { refresh: await detailOf(deps, params.id), copies_closed: closed };
      } catch (error) {
        // The refresh was found already, so it is one that was never released.
        if (error instanceof RequestError && error.code === 'not_found') {
          throw new ProblemError('invalid_request', 'Only a released refresh can be withdrawn.');
        }
        throw error;
      }
    },
  }),
];
