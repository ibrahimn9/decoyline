import {
  addLinkSchema,
  idSchema,
  linkRuleSchema,
  linkSchema,
  pageQuerySchema,
  pageSchema,
  planSchema,
  saveSliceSchema,
  sliceSchema,
  waitQuerySchema,
} from '@decoyline/contracts';
import type { Link, PlanAnswer, Slice } from '@decoyline/contracts';
import {
  addLink,
  decideLink,
  findLink,
  findPlan,
  findSlice,
  listLinks,
  listPlans,
  removeLink,
  requestPlan,
  saveSlice,
} from '@decoyline/db';
import type { LinkRow, PlanRow, SliceRow } from '@decoyline/db';
import { sealRowKeys } from '@decoyline/runtime';
import { z } from 'zod';

import { endpoint } from '../http/endpoint.ts';
import type { Deps } from '../http/endpoint.ts';
import { notFound, ProblemError } from '../http/problem.ts';
import { settled } from '../http/wait.ts';
import { personOf } from './session.ts';

const byId = z.strictObject({ id: idSchema });

const toSlice = (row: SliceRow | undefined): Slice =>
  row === undefined
    ? null
    : {
        root_table_id: row.rootTableId,
        root: row.root,
        share: row.share,
        row_limit: row.rowLimit,
        always_include: row.alwaysInclude,
      };

const toLink = (row: LinkRow): Link => ({
  id: row.id,
  child_table_id: row.childTableId,
  child: row.child,
  child_columns: row.childColumns,
  parent_table_id: row.parentTableId,
  parent: row.parent,
  parent_columns: row.parentColumns,
  only_when: row.onlyWhen,
  declared: row.declared,
  nullable: row.nullable,
  indexed: row.indexed,
  mode: row.mode,
});

/** The engine's words, in the API's spelling. A plan holds names and counts, never a key. */
function toPlanResult(plan: NonNullable<PlanRow['result']>): NonNullable<PlanAnswer['result']> {
  return {
    data_as_of: new Date(plan.dataAsOf).toISOString(),
    root: { schema: plan.root.schema, name: plan.root.name },
    share: plan.share,
    rows: plan.rows,
    bytes: plan.bytes,
    problems: plan.problems.map(({ code, message }) => ({ code, message })),
    warnings: plan.warnings.map(({ code, message }) => ({ code, message })),
    tables: plan.tables.map((table) => ({
      schema: table.schema,
      name: table.name,
      rows: table.rows,
      estimate: table.estimate,
      reason: table.reason,
      through: table.through,
    })),
    links: plan.links.map((link) => ({
      child: { schema: link.child.schema, name: link.child.name },
      parent: { schema: link.parent.schema, name: link.parent.name },
      child_columns: [...link.childColumns],
      parent_columns: [...link.parentColumns],
      only_when: link.onlyWhen,
      mode: link.mode,
      chosen: link.chosen,
      added: link.added,
      filled: link.filled,
      emptied: link.emptied,
    })),
    most_rows_through: plan.mostRowsThrough,
    left_out: plan.leftOut.map(({ kind, name, reason }) => ({ kind, name, reason })),
  };
}

const toPlan = (row: PlanRow): PlanAnswer => ({
  id: row.id,
  state: row.state,
  created_at: row.createdAt.toISOString(),
  finished_at: row.finishedAt?.toISOString() ?? null,
  error: row.error,
  result: row.result === null ? null : toPlanResult(row.result),
});

async function linkOf(deps: Deps, linkId: string): Promise<Link> {
  const found = await findLink(deps.pool, linkId);
  if (!found) throw notFound();
  return toLink(found);
}

/** Sealed with the source and table they belong to: only the worker can open them (FR-SLC-02). */
async function sealKeys(
  deps: Deps,
  sourceId: string,
  tableId: string,
  keys: readonly string[][] | null | undefined,
) {
  if (keys === undefined) return undefined;
  if (keys === null || keys.length === 0) return null;
  const width = keys[0]?.length ?? 0;
  if (keys.some((key) => key.length !== width)) {
    throw new ProblemError('invalid_request', 'Give every key the same number of values.', [
      'always_include',
    ]);
  }
  return {
    sealed: await sealRowKeys(deps.settings.SEAL_PUBLIC_KEY, keys, { sourceId, tableId }),
    count: keys.length,
    width,
  };
}

export const sliceEndpoints = [
  endpoint({
    method: 'GET',
    path: '/v1/sources/:id/slice',
    summary: 'Root table, share and limits; null until chosen',
    access: 'reviewer',
    scope: 'source',
    params: byId,
    answer: sliceSchema,
    handle: async ({ deps, sourceId }) => toSlice(await findSlice(deps.pool, sourceId ?? '')),
  }),
  endpoint({
    method: 'PUT',
    path: '/v1/sources/:id/slice',
    summary: 'Choose the root table, share and limits',
    access: 'reviewer',
    scope: 'source',
    params: byId,
    body: saveSliceSchema,
    answer: sliceSchema,
    handle: async ({ deps, body, caller, sourceId }) => {
      const source = sourceId ?? '';
      const alwaysInclude = await sealKeys(deps, source, body.root_table_id, body.always_include);
      await saveSlice(
        deps.pool,
        { sourceId: source, personId: personOf(caller).personId },
        {
          rootTableId: body.root_table_id,
          share: body.share,
          rowLimit: body.row_limit,
          ...(alwaysInclude !== undefined && { alwaysInclude }),
        },
      );
      return toSlice(await findSlice(deps.pool, source));
    },
  }),
  endpoint({
    method: 'GET',
    path: '/v1/sources/:id/links',
    summary: 'Links between tables',
    access: 'reviewer',
    scope: 'source',
    params: byId,
    query: pageQuerySchema,
    answer: pageSchema(linkSchema),
    handle: async ({ deps, query, sourceId }) => {
      const page = await listLinks(deps.pool, sourceId ?? '', query);
      return { items: page.items.map(toLink), next: page.next };
    },
  }),
  endpoint({
    method: 'POST',
    path: '/v1/sources/:id/links',
    summary: 'Add a link by hand',
    access: 'reviewer',
    scope: 'source',
    params: byId,
    body: addLinkSchema,
    answer: linkSchema,
    status: 201,
    handle: async ({ deps, body, caller, sourceId }) => {
      const id = await addLink(
        deps.pool,
        { sourceId: sourceId ?? '', personId: personOf(caller).personId },
        {
          childTableId: body.child_table_id,
          childColumns: body.child_columns,
          parentTableId: body.parent_table_id,
          parentColumns: body.parent_columns,
          onlyWhen: body.only_when,
        },
      );
      return linkOf(deps, id);
    },
  }),
  endpoint({
    method: 'PUT',
    path: '/v1/links/:id/rule',
    summary: 'Follow, required, soft or cut; null for the default',
    access: 'reviewer',
    scope: 'link',
    params: byId,
    body: linkRuleSchema,
    answer: linkSchema,
    handle: async ({ deps, params, body, caller, sourceId }) => {
      await decideLink(
        deps.pool,
        { sourceId: sourceId ?? '', personId: personOf(caller).personId },
        params.id,
        body.mode,
      );
      return linkOf(deps, params.id);
    },
  }),
  endpoint({
    method: 'DELETE',
    path: '/v1/links/:id',
    summary: 'Remove a link added by hand',
    access: 'reviewer',
    scope: 'link',
    params: byId,
    answer: z.undefined(),
    status: 204,
    handle: async ({ deps, params, caller, sourceId }) => {
      await removeLink(
        deps.pool,
        { sourceId: sourceId ?? '', personId: personOf(caller).personId },
        params.id,
      );
      return undefined;
    },
  }),
  endpoint({
    method: 'GET',
    path: '/v1/sources/:id/plans',
    summary: 'Plans, the newest first',
    access: 'reviewer',
    scope: 'source',
    params: byId,
    query: pageQuerySchema,
    answer: pageSchema(planSchema),
    handle: async ({ deps, query, sourceId }) => {
      const page = await listPlans(deps.pool, sourceId ?? '', query);
      return { items: page.items.map(toPlan), next: page.next };
    },
  }),
  endpoint({
    method: 'POST',
    path: '/v1/sources/:id/plans',
    summary: 'Count rows without copying',
    access: 'reviewer',
    scope: 'source',
    params: byId,
    query: waitQuerySchema,
    answer: planSchema,
    status: 202,
    handle: async ({ deps, query, sourceId }) => {
      const id = await requestPlan(deps.pool, sourceId ?? '');
      const row = await settled(
        query.wait,
        () => findPlan(deps.pool, id),
        ({ state }) => state === 'queued' || state === 'running',
      );
      return toPlan(row);
    },
  }),
  endpoint({
    method: 'GET',
    path: '/v1/plans/:id',
    summary: 'A plan and its result',
    access: 'reviewer',
    scope: 'plan',
    params: byId,
    answer: planSchema,
    handle: async ({ deps, params }) => {
      const found = await findPlan(deps.pool, params.id);
      if (!found) throw notFound();
      return toPlan(found);
    },
  }),
];
