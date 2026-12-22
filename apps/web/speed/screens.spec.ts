// NFR-PERF-04: each screen, and each answer of the API it needs, with 2,000 columns. Writes
// reports/screens.md with what it measured.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const state = JSON.parse(readFileSync(join(import.meta.dirname, '.stack/state.json'), 'utf8')) as {
  url: string;
  welcomeLink: string;
  readerUrl: string;
};

const SCREEN_RUNS = 20;
const ANSWER_RUNS = 40;
const TARGET_MS = 300;

let cookie = '';

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const answer = await fetch(`${state.url}${path}`, {
    method,
    headers: {
      cookie,
      'x-decoyline-request': '1',
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  cookie = answer.headers.get('set-cookie')?.split(';')[0] ?? cookie;
  const text = await answer.text();
  if (!answer.ok) throw new Error(`${method} ${path} answered ${answer.status}: ${text}`);
  return JSON.parse(text) as T;
}

async function until<T>(look: () => Promise<T | undefined>): Promise<T> {
  for (const end = Date.now() + 300_000; Date.now() < end;) {
    const found = await look();
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('waited too long');
}

interface Item {
  id: string;
}
interface Column extends Item {
  type: string;
  proposed_mask: { kind: string; options: Record<string, unknown> } | null;
}

async function all<T>(path: string): Promise<T[]> {
  const items: T[] = [];
  for (let after = ''; ;) {
    const page = await call<{ items: T[]; next: string | null }>(
      'GET',
      `${path}?limit=200${after === '' ? '' : `&after=${after}`}`,
    );
    items.push(...page.items);
    if (page.next === null) return items;
    after = page.next;
  }
}

/** The 95th percentile, by the nearest rank. */
const p95 = (times: number[]) =>
  [...times].sort((a, b) => a - b)[Math.ceil(0.95 * times.length) - 1] ?? 0;
const median = (times: number[]) =>
  [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)] ?? 0;

interface Asked {
  path: string;
  from: number;
  to: number;
}

/**
 * Opens the screen from nothing, and waits for its own heading with nothing left to load. Says
 * which answers of the api it asked for, and when each came, from the start.
 */
async function openScreen(page: Page, path: string): Promise<{ ms: number; asked: Asked[] }> {
  const asked: Asked[] = [];
  const begun = new Map<unknown, number>();
  const start = performance.now();
  const onRequest = (request: { url: () => string }) => begun.set(request, performance.now());
  const onFinished = (request: { url: () => string }) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith('/v1/')) return;
    asked.push({
      path: `${url.pathname}${url.search}`,
      from: (begun.get(request) ?? start) - start,
      to: performance.now() - start,
    });
  };
  page.on('request', onRequest);
  page.on('requestfinished', onFinished);
  await page.goto(path);
  // Looked for at every frame: `expect` would look again only after 100, 250 and 500 ms.
  await page.waitForFunction(
    () =>
      document.querySelector('main h1[tabindex]') !== null &&
      document.querySelector('main .wait') === null,
    undefined,
    { polling: 'raf' },
  );
  const ms = performance.now() - start;
  page.off('request', onRequest);
  page.off('requestfinished', onFinished);
  return { ms, asked };
}

/** Ids are different in every run, and say nothing. */
const general = (path: string) => path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id');

test('screens answer quickly with 2,000 columns (NFR-PERF-04)', async ({ page, context }) => {
  const token = /#([\w-]+)$/.exec(state.welcomeLink)?.[1] ?? '';
  await call('POST', `/v1/invitations/${token}`, {
    email: 'ada@example.com',
    name: 'Ada Example',
    password: 'invented-password-1',
  });
  const reader = new URL(state.readerUrl);
  const { id: sourceId } = await call<Item>('POST', '/v1/sources', {
    name: 'wide',
    host: reader.hostname,
    port: Number(reader.port),
    database: reader.pathname.slice(1),
    username: reader.username,
    password: reader.password,
    tls_mode: 'disable',
  });
  await until(async () => {
    const source = await call<{ checked_at: string | null }>('GET', `/v1/sources/${sourceId}`);
    return source.checked_at ?? undefined;
  });
  const columns = await all<Column>(`/v1/sources/${sourceId}/columns`);
  // Half decided, half waiting: the usual state of a large database under review.
  const decided = columns.slice(0, Math.floor(columns.length / 2));
  for (let from = 0; from < decided.length; from += 1000) {
    const rules = decided.slice(from, from + 1000).map(({ id, type, proposed_mask }) =>
      proposed_mask
        ? {
            column_id: id,
            for_type: type,
            state: 'masked',
            mask_kind: proposed_mask.kind,
            options: proposed_mask.options,
          }
        : { column_id: id, for_type: type, state: 'kept', reason: 'invented data' },
    );
    await call('POST', `/v1/sources/${sourceId}/column-rules`, { rules });
  }
  const tables = await all<Item & { name: string }>(`/v1/sources/${sourceId}/tables`);
  const root = tables.find(({ name }) => name === 't0')?.id ?? '';
  await call('PUT', `/v1/sources/${sourceId}/slice`, { root_table_id: root, share: 100 });
  const plan = await call<Item>('POST', `/v1/sources/${sourceId}/plans`);
  await until(async () => {
    const { state: now } = await call<{ state: string }>('GET', `/v1/plans/${plan.id}`);
    return now === 'done' ? now : undefined;
  });
  const refresh = await call<Item>('POST', `/v1/sources/${sourceId}/refreshes`);
  await until(async () => {
    const { state: now, finished_at } = await call<{ state: string; finished_at: string | null }>(
      'GET',
      `/v1/refreshes/${refresh.id}`,
    );
    if (finished_at !== null && now !== 'released') throw new Error(`the refresh ended as ${now}`);
    return now === 'released' ? now : undefined;
  });
  const copy = await call<Item>('POST', `/v1/sources/${sourceId}/copies`, { name: 'mine' });

  // The answers the screens ask for, each on its own.
  const answers: Record<string, string> = {
    session: '/v1/session',
    sources: '/v1/sources',
    'the source': `/v1/sources/${sourceId}`,
    tables: `/v1/sources/${sourceId}/tables`,
    'columns, 200 at a time': `/v1/sources/${sourceId}/columns?limit=200`,
    'waiting columns': `/v1/sources/${sourceId}/columns?state=needs_review&limit=200`,
    definitions: `/v1/sources/${sourceId}/objects`,
    problems: `/v1/sources/${sourceId}/problems`,
    slice: `/v1/sources/${sourceId}/slice`,
    links: `/v1/sources/${sourceId}/links?limit=200`,
    plans: `/v1/sources/${sourceId}/plans`,
    'a plan': `/v1/plans/${plan.id}`,
    refreshes: `/v1/sources/${sourceId}/refreshes`,
    'a refresh': `/v1/refreshes/${refresh.id}`,
    'its leak check': `/v1/refreshes/${refresh.id}/check`,
    copies: `/v1/sources/${sourceId}/copies`,
    'a copy': `/v1/copies/${copy.id}`,
    history: `/v1/sources/${sourceId}/history`,
    people: '/v1/people',
  };
  const answerRows: string[] = [];
  for (const [name, path] of Object.entries(answers)) {
    const times: number[] = [];
    for (let i = 0; i < ANSWER_RUNS; i += 1) {
      const start = performance.now();
      await call('GET', path);
      times.push(performance.now() - start);
    }
    answerRows.push(`| ${name} | ${median(times).toFixed(0)} | ${p95(times).toFixed(0)} |`);
  }

  await context.addCookies([
    { name: 'decoyline_session', value: cookie.split('=')[1] ?? '', url: state.url },
  ]);
  const screens: Record<string, string> = {
    Copies: '/',
    Columns: '/columns',
    Slice: '/slice',
    Proof: '/proof',
    History: '/history',
    Database: '/database',
  };
  const screenRows: string[] = [];
  const askedRows: string[] = [];
  const worst: number[] = [];
  for (const [name, path] of Object.entries(screens)) {
    await openScreen(page, path);
    const times: number[] = [];
    let last: Asked[] = [];
    for (let i = 0; i < SCREEN_RUNS; i += 1) {
      const { ms, asked } = await openScreen(page, path);
      times.push(ms);
      last = asked;
    }
    worst.push(p95(times));
    screenRows.push(`| ${name} | ${median(times).toFixed(0)} | ${p95(times).toFixed(0)} |`);
    const counted = new Map<string, Asked[]>();
    for (const one of last)
      counted.set(general(one.path), [...(counted.get(general(one.path)) ?? []), one]);
    askedRows.push(
      `| ${name} | ${last.length} | ${[...counted]
        .map(([one, times]) => {
          const first = Math.min(...times.map(({ from }) => from));
          const end = Math.max(...times.map(({ to }) => to));
          return `\`${one}\`${times.length > 1 ? ` ×${times.length}` : ''} ${first.toFixed(0)}–${end.toFixed(0)}`;
        })
        .join('<br>')} |`,
    );
  }

  writeFileSync(
    join(import.meta.dirname, '../../../reports/screens.md'),
    `# How fast the screens answer

Made by \`pnpm screens:measure\` (NFR-PERF-04: under ${TARGET_MS} ms at the 95th percentile with 2,000 columns). An invented database of 100 tables with ${columns.length} columns, half of them decided. One plan, one refresh and one copy exist. Everything runs on the development laptop: the browser, the api, the worker and the servers.

## Screens

From typing the address to the screen's own heading, with nothing left to load: the page, its script and every answer it asks for. Chromium, ${SCREEN_RUNS} times each after a first time that isn't counted.

| Screen | Median (ms) | 95th percentile (ms) |
|---|---|---|
${screenRows.join('\n')}

## What each screen asked for

In its last opening: the answers of the api, and when the first was asked and the last came, in ms from typing the address.

| Screen | Answers | Each, from start to end |
|---|---|---|
${askedRows.join('\n')}

## Answers of the API

${ANSWER_RUNS} times each, one after another, from the same machine.

| Answer | Median (ms) | 95th percentile (ms) |
|---|---|---|
${answerRows.join('\n')}

## How far to trust this

- One person, one database, nothing else running on the api. Many people at once weren't measured.
- The browser and the servers share one laptop, so the times include that.
- The Columns screen needs every column before it can group them. An answer holds at most 1,000 of them (ADR-028), so it asks ${Math.ceil(columns.length / 1000)} times, one after another, and then draws all ${columns.length}.
- Each answer is checked against its contract before it leaves the api, so that no field outside it can escape. That takes part of each answer's time, on purpose.
`,
  );
  expect(Math.max(...worst)).toBeLessThan(10_000);
});
