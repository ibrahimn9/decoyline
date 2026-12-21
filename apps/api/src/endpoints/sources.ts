import {
  changeSourceSchema,
  createSourceSchema,
  createTokenSchema,
  emptySchema,
  idSchema,
  newTokenSchema,
  problemsSchema,
  removeSourceSchema,
  sourceSchema,
  tokenSchema,
} from '@decoyline/contracts';
import type { Source } from '@decoyline/contracts';
import {
  askToRead,
  changeSource,
  createSource,
  createToken,
  findSourceView,
  listSources,
  listTokens,
  requestMaskKey,
  requestSourceRemoval,
  revokeToken,
  sourceProblems,
} from '@decoyline/db';
import type { SourceAddressRow, SourceRole, SourceView, TokenRow } from '@decoyline/db';
import { sealPassword } from '@decoyline/runtime';
import { z } from 'zod';

import { endpoint } from '../http/endpoint.ts';
import type { Deps } from '../http/endpoint.ts';
import { notFound, ProblemError } from '../http/problem.ts';
import { roleOn } from '../http/register.ts';
import { hashOf, newToken } from '../http/secrets.ts';
import { personOf } from './session.ts';

const byId = z.strictObject({ id: idSchema });

const iso = (time: Date | string | null): string | null =>
  time === null ? null : new Date(time).toISOString();

/** The address and limits are for admins: others need the state, not the server. */
export function toSource(view: SourceView, role: SourceRole | 'admin'): Source {
  const state = view.readError ? 'failed' : view.checkedAt ? 'ready' : 'new';
  const { latestRefresh: latest, address } = view;
  return {
    id: view.id,
    name: view.name,
    state,
    server_version: view.serverVersion,
    checked_at: iso(view.checkedAt),
    read_error: view.readError,
    waiting: view.waiting,
    latest_refresh: latest && {
      id: latest.id,
      state: latest.state,
      data_as_of: iso(latest.dataAsOf),
      finished_at: iso(latest.finishedAt),
    },
    role,
    created_at: view.createdAt.toISOString(),
    ...(role === 'admin' && {
      address: {
        host: address.host,
        port: address.port,
        database: address.database,
        username: address.username,
        tls_mode: address.tlsMode,
        has_tls_authority: address.tlsAuthority !== null,
      },
      settings: view.settings,
      schedule: view.schedule,
    }),
  };
}

const toToken = (row: TokenRow) => ({
  id: row.id,
  name: row.name,
  role: row.role,
  prefix: row.prefix,
  expires_at: row.expiresAt.toISOString(),
  revoked: row.revoked,
  created_by: row.createdBy,
  created_at: row.createdAt.toISOString(),
});

/** Sealed with the address it may be sent to: the worker sends it nowhere else (ADR-018). */
const seal = (deps: Deps, password: string, address: SourceAddressRow) =>
  sealPassword(deps.settings.SEAL_PUBLIC_KEY, password, address);

const withoutNulls = (settings: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== null));

async function viewOf(deps: Deps, sourceId: string | null): Promise<SourceView> {
  const view = sourceId === null ? undefined : await findSourceView(deps.pool, sourceId);
  if (!view) throw notFound();
  return view;
}

export const sourceEndpoints = [
  endpoint({
    method: 'GET',
    path: '/v1/sources',
    summary: 'Sources the caller can see',
    access: 'developer',
    token: true,
    answer: z.strictObject({ items: z.array(sourceSchema) }),
    handle: async ({ deps, caller }) => {
      if (!caller) throw new Error('signed in');
      const rows = await listSources(deps.pool, caller);
      return { items: rows.map((row) => toSource(row, row.role)) };
    },
  }),
  endpoint({
    method: 'POST',
    path: '/v1/sources',
    summary: 'Connect a source; its check runs as a job',
    access: 'admin',
    body: createSourceSchema,
    answer: sourceSchema,
    status: 202,
    handle: async ({ deps, body, caller }) => {
      const address: SourceAddressRow = {
        host: body.host,
        port: body.port,
        database: body.database,
        username: body.username,
        tlsMode: body.tls_mode,
        tlsAuthority: body.tls_authority,
      };
      const sourceId = await createSource(deps.pool, personOf(caller).personId, {
        name: body.name,
        address,
        sealedPassword: await seal(deps, body.password, address),
        settings: body.settings,
      });
      return toSource(await viewOf(deps, sourceId), 'admin');
    },
  }),
  endpoint({
    method: 'GET',
    path: '/v1/sources/:id',
    summary: 'State, version, latest refresh, waiting decisions',
    access: 'developer',
    token: true,
    scope: 'source',
    params: byId,
    answer: sourceSchema,
    handle: async ({ deps, caller, sourceId }) => {
      const role = caller && sourceId ? roleOn(caller, sourceId) : undefined;
      if (!role) throw notFound();
      return toSource(await viewOf(deps, sourceId), role);
    },
  }),
  endpoint({
    method: 'PATCH',
    path: '/v1/sources/:id',
    summary: 'Name, address, password, limits',
    access: 'admin',
    scope: 'source',
    params: byId,
    body: changeSourceSchema,
    answer: sourceSchema,
    handle: async ({ deps, body, caller, sourceId }) => {
      const before = await viewOf(deps, sourceId);
      const address: SourceAddressRow = {
        host: body.host ?? before.address.host,
        port: body.port ?? before.address.port,
        database: body.database ?? before.address.database,
        username: body.username ?? before.address.username,
        tlsMode: body.tls_mode ?? before.address.tlsMode,
        tlsAuthority:
          body.tls_authority === undefined ? before.address.tlsAuthority : body.tls_authority,
      };
      await changeSource(deps.pool, personOf(caller).personId, before.id, {
        name: body.name,
        ...(body.password !== undefined && {
          address,
          sealedPassword: await seal(deps, body.password, address),
        }),
        settings: body.settings && withoutNulls({ ...before.settings, ...body.settings }),
        schedule: body.schedule,
      });
      return toSource(await viewOf(deps, before.id), 'admin');
    },
  }),
  endpoint({
    method: 'DELETE',
    path: '/v1/sources/:id',
    summary: 'Remove with its masters and copies; the body repeats the name',
    access: 'admin',
    scope: 'source',
    params: byId,
    body: removeSourceSchema,
    answer: emptySchema,
    status: 202,
    handle: async ({ deps, body, caller, sourceId }) => {
      const removed = await requestSourceRemoval(
        deps.pool,
        personOf(caller).personId,
        sourceId ?? '',
        body.name,
      );
      if (!removed) {
        throw new ProblemError('invalid_request', 'Type the name of the source exactly.', ['name']);
      }
      return {};
    },
  }),
  endpoint({
    method: 'POST',
    path: '/v1/sources/:id/read',
    summary: 'Read the structure again',
    access: 'reviewer',
    scope: 'source',
    params: byId,
    answer: emptySchema,
    status: 202,
    handle: async ({ deps, caller, sourceId }) => {
      await askToRead(deps.pool, sourceId ?? '', personOf(caller).personId);
      return {};
    },
  }),
  endpoint({
    method: 'GET',
    path: '/v1/sources/:id/problems',
    summary: 'What can’t be copied, and why',
    access: 'reviewer',
    scope: 'source',
    params: byId,
    answer: problemsSchema,
    handle: async ({ deps, sourceId }) => {
      const found = await sourceProblems(deps.pool, sourceId ?? '');
      return {
        read_error: found.readError,
        not_copied: found.notCopied,
        tables: found.tables,
        columns: found.columns,
      };
    },
  }),
  endpoint({
    method: 'POST',
    path: '/v1/sources/:id/mask-key',
    summary: 'New masking key',
    access: 'admin',
    scope: 'source',
    params: byId,
    answer: emptySchema,
    status: 202,
    handle: async ({ deps, caller, sourceId }) => {
      await requestMaskKey(deps.pool, {
        sourceId: sourceId ?? '',
        personId: personOf(caller).personId,
      });
      return {};
    },
  }),
  endpoint({
    method: 'GET',
    path: '/v1/sources/:id/tokens',
    summary: 'List tokens',
    access: 'admin',
    scope: 'source',
    params: byId,
    answer: z.strictObject({ items: z.array(tokenSchema) }),
    handle: async ({ deps, sourceId }) => ({
      items: (await listTokens(deps.pool, sourceId ?? '')).map(toToken),
    }),
  }),
  endpoint({
    method: 'POST',
    path: '/v1/sources/:id/tokens',
    summary: 'Create a token; it is in this answer, once',
    access: 'admin',
    scope: 'source',
    params: byId,
    body: createTokenSchema,
    answer: newTokenSchema,
    status: 201,
    handle: async ({ deps, body, caller, sourceId }) => {
      const token = newToken();
      const row = await createToken(deps.pool, personOf(caller).personId, sourceId ?? '', {
        name: body.name,
        role: body.role,
        days: body.expires_in_days,
        prefix: token.slice(0, 7),
        hash: hashOf(token),
      });
      return { ...toToken(row), token };
    },
  }),
  endpoint({
    method: 'DELETE',
    path: '/v1/tokens/:id',
    summary: 'Revoke a token',
    access: 'admin',
    scope: 'token',
    params: byId,
    answer: z.undefined(),
    status: 204,
    handle: async ({ deps, params, caller }) => {
      await revokeToken(deps.pool, personOf(caller).personId, params.id);
      return undefined;
    },
  }),
];
