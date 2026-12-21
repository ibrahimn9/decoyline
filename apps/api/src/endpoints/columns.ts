import {
  columnChangeSchema,
  columnRuleSchema,
  columnRulesSchema,
  columnSchema,
  columnsQuerySchema,
  idSchema,
  objectRuleSchema,
  objectSchema,
  pageQuerySchema,
  pageSchema,
  rulesSavedSchema,
  tableSchema,
} from '@decoyline/contracts';
import type { Column, ColumnChange, ColumnRule, SourceObject, Table } from '@decoyline/contracts';
import {
  columnHistory,
  decideColumns,
  decideObject,
  findObject,
  listColumns,
  listObjects,
  listTables,
  rulesState,
} from '@decoyline/db';
import type {
  ColumnChangeRow,
  ColumnDecision,
  ColumnRow,
  ObjectRow,
  StoredColumnRule,
  TableRow,
} from '@decoyline/db';
import { z } from 'zod';

import { endpoint } from '../http/endpoint.ts';
import type { Deps } from '../http/endpoint.ts';
import { notFound } from '../http/problem.ts';
import { personOf } from './session.ts';

const byId = z.strictObject({ id: idSchema });

const toTable = (row: TableRow): Table => ({
  id: row.id,
  schema: row.schema,
  name: row.name,
  key_columns: row.keyColumns,
  row_estimate: row.rowEstimate,
  problem: row.problem,
  columns: row.columns,
  waiting: row.waiting,
});

export const toColumn = (row: ColumnRow): Column => ({
  id: row.id,
  table_id: row.tableId,
  table: row.table,
  name: row.name,
  type: row.type,
  nullable: row.nullable,
  unique: row.unique,
  generated: row.generated,
  problem: row.problem,
  state: row.state,
  suggestion:
    row.suggested === null
      ? null
      : { kind: row.suggested, confidence: row.confidence, reason: row.reason },
  masks: row.masks,
  proposed_mask: row.proposedMask,
  mask: row.maskKind === null ? null : { kind: row.maskKind, options: row.options },
  reason: row.ruleReason,
  name_hits_reason: row.nameHitsReason,
  decided_by: row.decidedBy,
  decided_at: row.decidedAt?.toISOString() ?? null,
  json_paths: row.jsonPaths,
  examples: row.examples,
});

const toRule = (rule: StoredColumnRule) => ({
  state: rule.state,
  mask_kind: rule.mask_kind,
  options: rule.options,
  reason: rule.reason,
  name_hits_reason: rule.name_hits_reason ?? null,
  for_type: rule.for_type,
});

const toChange = (row: ColumnChangeRow): ColumnChange => ({
  id: row.id,
  at: row.at.toISOString(),
  by: row.byId === null ? null : { id: row.byId, name: row.byName ?? '' },
  action: row.action,
  from: toRule(row.from),
  to: toRule(row.to),
});

const toObject = (row: ObjectRow): SourceObject => ({
  id: row.id,
  kind: row.kind,
  identity: row.identity,
  reason: row.reason,
  fingerprint: row.fingerprint.toString('hex'),
  rule: row.rule && {
    keep: row.rule.keep,
    reason: row.rule.reason,
    decided_by: row.rule.decidedBy,
    decided_at: new Date(row.rule.decidedAt).toISOString(),
    current: row.rule.current,
  },
});

const toDecision = (columnId: string, rule: ColumnRule): ColumnDecision => ({
  columnId,
  forType: rule.for_type,
  state: rule.state,
  maskKind: rule.mask_kind ?? null,
  options: rule.options ?? {},
  reason: rule.reason ?? null,
  nameHitsReason: rule.name_hits_reason ?? null,
});

async function saved(deps: Deps, sourceId: string) {
  const state = await rulesState(deps.pool, sourceId);
  return { waiting: state.waiting, rules_changed: state.rulesChanged };
}

export const columnEndpoints = [
  endpoint({
    method: 'GET',
    path: '/v1/sources/:id/tables',
    summary: 'Tables with waiting counts',
    access: 'developer',
    scope: 'source',
    params: byId,
    query: pageQuerySchema,
    answer: pageSchema(tableSchema),
    handle: async ({ deps, query, sourceId }) => {
      const page = await listTables(deps.pool, sourceId ?? '', query);
      return { items: page.items.map(toTable), next: page.next };
    },
  }),
  endpoint({
    method: 'GET',
    path: '/v1/sources/:id/columns',
    summary: 'Columns with state, suggestion and example fakes',
    access: 'developer',
    scope: 'source',
    params: byId,
    query: columnsQuerySchema,
    answer: pageSchema(columnSchema),
    handle: async ({ deps, query, sourceId }) => {
      const page = await listColumns(
        deps.pool,
        sourceId ?? '',
        { state: query.state, tableId: query.table, kind: query.kind },
        query,
      );
      return { items: page.items.map(toColumn), next: page.next };
    },
  }),
  endpoint({
    method: 'PUT',
    path: '/v1/columns/:id/rule',
    summary: 'Decide for one column',
    access: 'reviewer',
    scope: 'column',
    params: byId,
    body: columnRuleSchema,
    answer: rulesSavedSchema,
    handle: async ({ deps, params, body, caller, sourceId }) => {
      const by = { sourceId: sourceId ?? '', personId: personOf(caller).personId };
      await decideColumns(deps.pool, by, [toDecision(params.id, body)]);
      return saved(deps, by.sourceId);
    },
  }),
  endpoint({
    method: 'POST',
    path: '/v1/sources/:id/column-rules',
    summary: 'Decide for several columns, all or nothing',
    access: 'reviewer',
    scope: 'source',
    params: byId,
    body: columnRulesSchema,
    answer: rulesSavedSchema,
    handle: async ({ deps, body, caller, sourceId }) => {
      const by = { sourceId: sourceId ?? '', personId: personOf(caller).personId };
      await decideColumns(
        deps.pool,
        by,
        body.rules.map(({ column_id, ...rule }) => toDecision(column_id, rule)),
      );
      return saved(deps, by.sourceId);
    },
  }),
  endpoint({
    method: 'GET',
    path: '/v1/columns/:id/history',
    summary: 'Who decided what about a column, the newest first',
    access: 'reviewer',
    scope: 'column',
    params: byId,
    query: pageQuerySchema,
    answer: pageSchema(columnChangeSchema),
    handle: async ({ deps, params, query, sourceId }) => {
      const page = await columnHistory(deps.pool, sourceId ?? '', params.id, query);
      return { items: page.items.map(toChange), next: page.next };
    },
  }),
  endpoint({
    method: 'GET',
    path: '/v1/sources/:id/objects',
    summary: 'Functions, views and defaults to review',
    access: 'reviewer',
    scope: 'source',
    params: byId,
    query: pageQuerySchema,
    answer: pageSchema(objectSchema),
    handle: async ({ deps, query, sourceId }) => {
      const page = await listObjects(deps.pool, sourceId ?? '', query);
      return { items: page.items.map(toObject), next: page.next };
    },
  }),
  endpoint({
    method: 'PUT',
    path: '/v1/objects/:id/rule',
    summary: 'Keep or leave out a definition',
    access: 'reviewer',
    scope: 'object',
    params: byId,
    body: objectRuleSchema,
    answer: objectSchema,
    handle: async ({ deps, params, body, caller, sourceId }) => {
      await decideObject(
        deps.pool,
        { sourceId: sourceId ?? '', personId: personOf(caller).personId },
        {
          objectId: params.id,
          fingerprint: Buffer.from(body.fingerprint, 'hex'),
          keep: body.keep,
          reason: body.reason,
        },
      );
      const found = await findObject(deps.pool, params.id);
      if (!found) throw notFound();
      return toObject(found);
    },
  }),
];
