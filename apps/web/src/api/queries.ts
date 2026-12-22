import {
  checkReportSchema,
  columnChangeSchema,
  columnSchema,
  copySchema,
  historyEntrySchema,
  linkSchema,
  objectSchema,
  pageSchema,
  personSchema,
  planSchema,
  problemsSchema,
  refreshDetailSchema,
  refreshSchema,
  sessionSchema,
  settingsSchema,
  sliceSchema,
  sourceSchema,
  tableSchema,
  tokenSchema,
} from '@decoyline/contracts';
import type { Refresh, Session } from '@decoyline/contracts';
import {
  MutationCache,
  QueryCache,
  QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { z } from 'zod';

import { ApiError, call, callAll, hasCode } from './client.ts';

const SESSION = ['session'];

/** A session that ended shows the sign-in page, whatever was asked. */
export function createQueryClient(): QueryClient {
  const onError = (error: Error) => {
    if (hasCode(error, 'not_signed_in')) client.setQueryData<Session | null>(SESSION, null);
  };
  const client = new QueryClient({
    queryCache: new QueryCache({ onError }),
    mutationCache: new MutationCache({ onError }),
    defaultOptions: {
      queries: {
        staleTime: 5_000,
        // The API's own refusals don't change by asking again.
        retry: (times, error) => !(error instanceof ApiError) && times < 2,
      },
    },
  });
  return client;
}

/** Null: nobody is signed in. */
export const useSession = () =>
  useQuery({
    queryKey: SESSION,
    staleTime: 60_000,
    queryFn: async (): Promise<Session | null> => {
      try {
        return await call('GET', '/v1/session', sessionSchema);
      } catch (error) {
        if (hasCode(error, 'not_signed_in')) return null;
        throw error;
      }
    },
  });

/** Everything about one source is below this key, so one change can ask for all of it again. */
const about = (sourceId: string, ...rest: string[]) => ['source', sourceId, ...rest];
const v1 = (sourceId: string, path = '') => `/v1/sources/${sourceId}${path}`;

const RUNNING: ReadonlySet<string> = new Set([
  'queued',
  'reading',
  'building',
  'checking',
] satisfies Refresh['state'][]);
export const isRunning = ({ state }: { state: string }) => RUNNING.has(state);

const SOON = 2_000;
const LATER = 60_000;

/** `soon`: something was asked of the worker, and its answer appears here. */
export const useSource = (id: string, soon = false) =>
  useQuery({
    queryKey: about(id, 'itself'),
    queryFn: () => call('GET', v1(id), sourceSchema),
    refetchInterval: ({ state: { data } }) =>
      soon || data?.state === 'new' || (data?.latest_refresh && isRunning(data.latest_refresh))
        ? SOON
        : LATER,
  });

/**
 * The worker changes things too: a refresh reads the structure again, and ends. What the screen
 * shows of the source is then asked again, wherever the person is.
 */
export function useFollowed(id: string): void {
  const client = useQueryClient();
  const { data } = useSource(id);
  const latest = data?.latest_refresh;
  const mark = data && [data.checked_at, latest?.id, latest?.state].join(' ');
  const last = useRef(mark);
  useEffect(() => {
    if (last.current !== undefined && last.current !== mark) {
      void client.invalidateQueries({
        queryKey: about(id),
        predicate: ({ queryKey }) => queryKey[2] !== 'itself',
      });
    }
    last.current = mark;
  }, [client, id, mark]);
}

export const useCopies = (id: string) =>
  useQuery({
    queryKey: about(id, 'copies'),
    queryFn: () => callAll(v1(id, '/copies'), copySchema),
    refetchInterval: ({ state }) =>
      state.data?.some((copy) => copy.state === 'requested' || copy.reset_requested)
        ? 1_000
        : LATER,
  });

/** The last 50. Older ones are in the history. */
export const useRefreshes = (id: string) =>
  useQuery({
    queryKey: about(id, 'refreshes'),
    queryFn: async () =>
      (await call('GET', v1(id, '/refreshes?limit=50'), pageSchema(refreshSchema))).items,
    refetchInterval: ({ state }) => (state.data?.some(isRunning) ? SOON : LATER),
  });

export const useRefresh = (sourceId: string, id: string | undefined) =>
  useQuery({
    queryKey: about(sourceId, 'refresh', id ?? ''),
    enabled: id !== undefined,
    queryFn: () => call('GET', `/v1/refreshes/${id ?? ''}`, refreshDetailSchema),
    refetchInterval: ({ state }) => (state.data && isRunning(state.data) ? 1_000 : false),
  });

/** Null until the leak check of this refresh ran. */
export const useCheck = (sourceId: string, id: string | undefined) =>
  useQuery({
    queryKey: about(sourceId, 'check', id ?? ''),
    enabled: id !== undefined,
    queryFn: async () => {
      try {
        return await call('GET', `/v1/refreshes/${id ?? ''}/check`, checkReportSchema);
      } catch (error) {
        if (hasCode(error, 'not_found')) return null;
        throw error;
      }
    },
  });

export const useTables = (id: string) =>
  useQuery({
    queryKey: about(id, 'tables'),
    queryFn: () => callAll(v1(id, '/tables'), tableSchema),
  });

export const useColumns = (id: string) =>
  useQuery({
    queryKey: about(id, 'columns'),
    // The api gives more columns at a time than other items (ADR-028).
    queryFn: () => callAll(v1(id, '/columns'), columnSchema, 1000),
  });

export const useColumnHistory = (sourceId: string, id: string) =>
  useQuery({
    queryKey: about(sourceId, 'column-history', id),
    queryFn: async () =>
      (await call('GET', `/v1/columns/${id}/history?limit=20`, pageSchema(columnChangeSchema)))
        .items,
  });

export const useObjects = (id: string, enabled: boolean) =>
  useQuery({
    queryKey: about(id, 'objects'),
    enabled,
    queryFn: () => callAll(v1(id, '/objects'), objectSchema),
  });

export const useSlice = (id: string, enabled = true) =>
  useQuery({
    queryKey: about(id, 'slice'),
    enabled,
    queryFn: () => call('GET', v1(id, '/slice'), sliceSchema),
  });

export const useLinks = (id: string) =>
  useQuery({
    queryKey: about(id, 'links'),
    queryFn: () => callAll(v1(id, '/links'), linkSchema),
  });

/** The last plan that finished, and the one that runs, if any. */
export const usePlans = (id: string) =>
  useQuery({
    queryKey: about(id, 'plans'),
    queryFn: async () =>
      (await call('GET', v1(id, '/plans?limit=10'), pageSchema(planSchema))).items,
    refetchInterval: ({ state }) =>
      state.data?.some((plan) => plan.state === 'queued' || plan.state === 'running')
        ? 1_000
        : false,
  });

export const useProblems = (id: string) =>
  useQuery({
    queryKey: about(id, 'problems'),
    queryFn: () => call('GET', v1(id, '/problems'), problemsSchema),
  });

export const useTokens = (id: string) =>
  useQuery({
    queryKey: about(id, 'tokens'),
    queryFn: async () =>
      (await call('GET', v1(id, '/tokens'), z.strictObject({ items: z.array(tokenSchema) }))).items,
  });

export const useHistory = (id: string) =>
  useInfiniteQuery({
    queryKey: about(id, 'history'),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      call(
        'GET',
        v1(id, `/history?limit=50${pageParam === null ? '' : `&after=${pageParam}`}`),
        pageSchema(historyEntrySchema),
      ),
    getNextPageParam: ({ next }) => next,
  });

export const usePeople = () =>
  useQuery({ queryKey: ['people'], queryFn: () => callAll('/v1/people', personSchema) });

export const useDefaultLimits = () =>
  useQuery({
    queryKey: ['settings'],
    queryFn: () => call('GET', '/v1/settings', settingsSchema),
  });

/**
 * Something a person does. Afterwards everything below `key` is asked again, before the action
 * counts as done: a button never comes back over an old state.
 */
export function useAction<I, O>(key: readonly string[], run: (input: I) => Promise<O>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSettled: () => client.invalidateQueries({ queryKey: key }),
  });
}

export const useSourceAction = <I, O>(sourceId: string, run: (input: I) => Promise<O>) =>
  useAction(about(sourceId), run);
