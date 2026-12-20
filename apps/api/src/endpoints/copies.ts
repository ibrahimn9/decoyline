import { setTimeout as sleep } from 'node:timers/promises';

import {
  changeCopySchema,
  copiesQuerySchema,
  copySchema,
  createCopySchema,
  durationMs,
  idSchema,
  pageSchema,
  waitQuerySchema,
} from '@decoyline/contracts';
import type { Copy } from '@decoyline/contracts';
import {
  changeCopy,
  deleteCopy,
  findCopy,
  listCopies,
  renewCopyPassword,
  requestCopy,
  resetCopy,
} from '@decoyline/db';
import type { Caller, CopyOwner, CopyRow } from '@decoyline/db';
import { z } from 'zod';

import { endpoint } from '../http/endpoint.ts';
import type { Context, Deps } from '../http/endpoint.ts';
import { notFound, ProblemError } from '../http/problem.ts';
import { roleOn } from '../http/register.ts';

const byId = z.strictObject({ id: idSchema });

function toCopy(deps: Deps, row: CopyRow, password?: string): Copy {
  return {
    id: row.id,
    source_id: row.sourceId,
    name: row.name,
    state: row.state,
    shared: row.shared,
    owner_id: row.ownerId,
    token_id: row.tokenId,
    refresh_id: row.refreshId,
    data_as_of: row.dataAsOf?.toISOString() ?? null,
    size_bytes: row.sizeBytes,
    expires_at: row.expiresAt.toISOString(),
    created_at: row.createdAt.toISOString(),
    why: row.why,
    reset_requested: row.resetRequested,
    connection: {
      host: deps.settings.COPIES_PUBLIC_HOST,
      port: deps.settings.COPIES_PUBLIC_PORT,
      database: row.database,
      user: row.user,
      ...(password !== undefined && { password }),
    },
  };
}

const ownerOf = (caller: Caller | null): CopyOwner => {
  if (caller === null) throw new Error('copies are for people and tokens');
  return caller.kind === 'person' ? { personId: caller.personId } : { tokenId: caller.tokenId };
};

const owns = (caller: Caller | null, copy: CopyRow): boolean =>
  caller?.kind === 'person' ? copy.ownerId === caller.personId : copy.tokenId === caller?.tokenId;

/**
 * Who may do what with a copy (FR-CPY-03, ADR-026). Its owner, everything. Somebody who may see
 * it, because it is shared or they review the source, may look. An admin may also delete it.
 */
async function copyFor(
  context: Context<{ id: string }, unknown, unknown>,
  need: 'see' | 'own' | 'delete',
): Promise<CopyRow> {
  const { deps, params, caller, sourceId } = context;
  const copy = await findCopy(deps.pool, params.id);
  const role = caller && sourceId ? roleOn(caller, sourceId) : undefined;
  if (!copy || role === undefined) throw notFound();
  const mine = owns(caller, copy);
  if (!mine && !copy.shared && role === 'developer') throw notFound();
  if (need === 'see' || mine || (need === 'delete' && role === 'admin')) return copy;
  throw new ProblemError('role_too_low', 'Only its owner can do this.');
}

/** `?wait=`: until the copy is ready or has failed, or the time is up (LLD 6 §1). */
async function settled(deps: Deps, copyId: string, seconds: number): Promise<CopyRow> {
  const until = performance.now() + seconds * 1000;
  for (;;) {
    const copy = await findCopy(deps.pool, copyId);
    if (!copy) throw notFound();
    const busy = copy.state === 'requested' || (copy.state === 'ready' && copy.resetRequested);
    if (!busy || performance.now() >= until) return copy;
    await sleep(500);
  }
}

const expiryOf = (body: { expires_at?: string | undefined; expires_in?: string | undefined }) => {
  if (body.expires_at !== undefined) return new Date(body.expires_at);
  if (body.expires_in !== undefined) return new Date(Date.now() + durationMs(body.expires_in));
  return undefined;
};

export const copyEndpoints = [
  endpoint({
    method: 'GET',
    path: '/v1/sources/:id/copies',
    summary: 'Own and shared copies; a reviewer sees all',
    access: 'developer',
    token: true,
    scope: 'source',
    params: byId,
    query: copiesQuerySchema,
    answer: pageSchema(copySchema),
    handle: async ({ deps, query, caller, sourceId }) => {
      const role = caller && sourceId ? roleOn(caller, sourceId) : undefined;
      const page = await listCopies(
        deps.pool,
        sourceId ?? '',
        {
          all: role === 'reviewer' || role === 'admin',
          personId: caller?.kind === 'person' ? caller.personId : null,
          tokenId: caller?.kind === 'token' ? caller.tokenId : null,
        },
        query,
      );
      return { items: page.items.map((row) => toCopy(deps, row)), next: page.next };
    },
  }),
  endpoint({
    method: 'POST',
    path: '/v1/sources/:id/copies',
    summary: 'Create a copy; the password is in this answer, once',
    access: 'developer',
    token: true,
    scope: 'source',
    params: byId,
    query: waitQuerySchema,
    body: createCopySchema,
    answer: copySchema,
    status: 202,
    handle: async ({ deps, query, body, caller, sourceId }) => {
      const expiresAt = expiryOf(body);
      const made = await requestCopy(deps.pool, {
        sourceId: sourceId ?? '',
        owner: ownerOf(caller),
        name: body.name,
        shared: body.shared,
        ...(expiresAt !== undefined && { expiresAt }),
      });
      return toCopy(deps, await settled(deps, made.id, query.wait ?? 0), made.password);
    },
  }),
  endpoint({
    method: 'GET',
    path: '/v1/copies/:id',
    summary: 'State and address',
    access: 'developer',
    token: true,
    scope: 'copy',
    params: byId,
    answer: copySchema,
    handle: async (context) => toCopy(context.deps, await copyFor(context, 'see')),
  }),
  endpoint({
    method: 'POST',
    path: '/v1/copies/:id/password',
    summary: 'Make a new password and show it once',
    access: 'developer',
    token: true,
    scope: 'copy',
    params: byId,
    answer: copySchema,
    handle: async (context) => {
      const copy = await copyFor(context, 'own');
      const { password } = await renewCopyPassword(
        context.deps.pool,
        copy.id,
        ownerOf(context.caller),
      );
      const now = await findCopy(context.deps.pool, copy.id);
      if (!now) throw notFound();
      return toCopy(context.deps, now, password);
    },
  }),
  endpoint({
    method: 'POST',
    path: '/v1/copies/:id/reset',
    summary: 'Start over from the latest refresh',
    access: 'developer',
    token: true,
    scope: 'copy',
    params: byId,
    query: waitQuerySchema,
    answer: copySchema,
    status: 202,
    handle: async (context) => {
      const copy = await copyFor(context, 'own');
      await resetCopy(context.deps.pool, copy.id, ownerOf(context.caller));
      return toCopy(context.deps, await settled(context.deps, copy.id, context.query.wait ?? 0));
    },
  }),
  endpoint({
    method: 'PATCH',
    path: '/v1/copies/:id',
    summary: 'Name, expiry, shared',
    access: 'developer',
    token: true,
    scope: 'copy',
    params: byId,
    body: changeCopySchema,
    answer: copySchema,
    handle: async (context) => {
      const { deps, body, caller } = context;
      const copy = await copyFor(context, 'own');
      const expiresAt = expiryOf(body);
      await changeCopy(deps.pool, copy.id, ownerOf(caller), {
        ...(body.name !== undefined && { name: body.name }),
        ...(body.shared !== undefined && { shared: body.shared }),
        ...(expiresAt !== undefined && { expiresAt }),
      });
      const now = await findCopy(deps.pool, copy.id);
      if (!now) throw notFound();
      return toCopy(deps, now);
    },
  }),
  endpoint({
    method: 'DELETE',
    path: '/v1/copies/:id',
    summary: 'Delete a copy; the worker removes it within a minute',
    access: 'developer',
    token: true,
    scope: 'copy',
    params: byId,
    answer: copySchema,
    status: 202,
    handle: async (context) => {
      const copy = await copyFor(context, 'delete');
      await deleteCopy(context.deps.pool, copy.id, ownerOf(context.caller));
      const now = await findCopy(context.deps.pool, copy.id);
      if (!now) throw notFound();
      return toCopy(context.deps, now);
    },
  }),
];
