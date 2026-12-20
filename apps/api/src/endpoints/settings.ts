import {
  changeSettingsSchema,
  historyEntrySchema,
  idSchema,
  LIMIT_NAMES,
  LIMITS,
  pageQuerySchema,
  pageSchema,
  settingsSchema,
} from '@decoyline/contracts';
import type { HistoryEntry, Settings } from '@decoyline/contracts';
import { changeDefaultLimits, listHistory, readDefaultLimits } from '@decoyline/db';
import type { HistoryRow } from '@decoyline/db';
import { z } from 'zod';

import { endpoint } from '../http/endpoint.ts';
import type { Deps } from '../http/endpoint.ts';
import { personOf } from './session.ts';

const byId = z.strictObject({ id: idSchema });

function toEntry(row: HistoryRow): HistoryEntry {
  const by: HistoryEntry['by'] =
    row.personId !== null
      ? { kind: 'person', id: row.personId, name: row.personName ?? '' }
      : row.tokenId !== null
        ? { kind: 'token', id: row.tokenId, name: row.tokenName ?? '' }
        : null;
  return {
    id: row.id,
    at: row.at.toISOString(),
    action: row.action,
    subject: row.subject,
    by,
    details: row.details,
  };
}

async function settingsOf(deps: Deps): Promise<Settings> {
  const chosen = await readDefaultLimits(deps.pool);
  const limits = Object.fromEntries(
    LIMIT_NAMES.map((name) => {
      const { usual, most } = LIMITS[name];
      const value = chosen[name];
      return [name, { value: value ?? usual, chosen: value !== undefined, built_in: usual, most }];
    }),
  ) as Settings['limits'];
  return { limits };
}

export const settingEndpoints = [
  endpoint({
    method: 'GET',
    path: '/v1/sources/:id/history',
    summary: 'Who did what, the newest first',
    access: 'reviewer',
    scope: 'source',
    params: byId,
    query: pageQuerySchema,
    answer: pageSchema(historyEntrySchema),
    handle: async ({ deps, query, sourceId }) => {
      const page = await listHistory(deps.pool, sourceId ?? '', query);
      return { items: page.items.map(toEntry), next: page.next };
    },
  }),
  endpoint({
    method: 'GET',
    path: '/v1/settings',
    summary: 'Default limits',
    access: 'admin',
    answer: settingsSchema,
    handle: ({ deps }) => settingsOf(deps),
  }),
  endpoint({
    method: 'PATCH',
    path: '/v1/settings',
    summary: 'Change default limits; null gives back the built-in value',
    access: 'admin',
    body: changeSettingsSchema,
    answer: settingsSchema,
    handle: async ({ deps, body, caller }) => {
      const changes = Object.fromEntries(
        Object.entries(body.limits).filter(([, value]) => value !== undefined),
      ) as Record<string, number | null>;
      await changeDefaultLimits(deps.pool, personOf(caller).personId, changes);
      return settingsOf(deps);
    },
  }),
];
