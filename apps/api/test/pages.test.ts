import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { connectPool } from '@decoyline/db';
import { createLogger, Registry } from '@decoyline/runtime';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApi } from '../src/app.ts';
import { createLimits } from '../src/http/limits.ts';
import { requestTimes } from '../src/http/metrics.ts';
import { readPages } from '../src/http/pages.ts';
import { readApiSettings } from '../src/settings.ts';
import { SETTINGS } from './support.ts';

describe('the interface, served by the api (ADR-027)', () => {
  let outside: string;
  let api: NestFastifyApplication;
  const pool = connectPool(SETTINGS.DATABASE_URL, { max: 1, onIdleError: () => undefined });
  const get = (url: string, headers: Record<string, string> = {}) =>
    api.inject({ method: 'GET', url, headers });

  beforeAll(async () => {
    outside = await mkdtemp(join(tmpdir(), 'decoyline-pages-'));
    const folder = join(outside, 'dist');
    await mkdir(join(folder, 'assets'), { recursive: true });
    await writeFile(join(outside, 'secret.txt'), 'outside');
    await writeFile(join(folder, 'index.html'), '<!doctype html><title>Decoyline</title>');
    await writeFile(join(folder, 'assets/app-a1b2.js'), 'console.log(1)');
    await writeFile(join(folder, 'notes.unknown'), 'not a type we serve');
    api = await createApi({
      pool,
      settings: readApiSettings({ ...SETTINGS, WEB_DIR: folder }),
      logger: createLogger({ service: 'api', level: 'silent' }),
      limits: createLimits(),
      requestTimes: requestTimes(new Registry()),
    });
    await api.init();
  });
  afterAll(async () => {
    await api.close();
    await pool.end();
    await rm(outside, { recursive: true });
  });

  it('answers the page for every place in it, and never frames or loads from elsewhere', async () => {
    for (const url of ['/', '/columns?source=1', '/proof/0197a1', '/v1s']) {
      const page = await get(url);
      expect([url, page.statusCode, page.body]).toEqual([url, 200, expect.stringContaining('Dec')]);
      expect(page.headers['cache-control']).toBe('no-cache');
      expect(page.headers['content-security-policy']).toMatch(
        /default-src 'none'.*frame-ancestors/,
      );
      expect(page.headers['content-security-policy']).not.toMatch(/unsafe|https?:|\*/);
      expect(page.headers['x-content-type-options']).toBe('nosniff');
    }
  });

  it('keeps files with a hash in their name for good, and packs what is text', async () => {
    const plain = await get('/assets/app-a1b2.js');
    expect(plain.headers['cache-control']).toContain('immutable');
    expect(plain.headers['content-type']).toMatch(/^text\/javascript/);
    const packed = await get('/assets/app-a1b2.js', { 'accept-encoding': 'gzip, br' });
    expect(packed.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(packed.rawPayload).toString()).toBe(plain.body);
    const again = await get('/', { 'if-none-match': String((await get('/')).headers.etag) });
    expect(again.statusCode).toBe(304);
  });

  it('answers a problem for the API’s own addresses and for files that aren’t there', async () => {
    const missing = ['/v1/nothing', '/v1', '/assets/old.js', '/notes.unknown', '/../secret.txt'];
    for (const url of [
      ...missing,
      '/%2e%2e/secret.txt',
      '/..%2fsecret.txt',
      '/assets/../../secret.txt',
    ]) {
      const answer = await get(url);
      expect([url, answer.statusCode]).toEqual([url, 404]);
      expect(answer.headers['content-type']).toMatch(/^application\/problem\+json/);
    }
    expect((await api.inject({ method: 'POST', url: '/columns' })).statusCode).toBe(404);
    expect((await get('/healthz')).json()).toEqual({ status: 'ok' });
  });

  it('refuses a folder without a page', async () => {
    await expect(readPages(outside)).rejects.toThrow('WEB_DIR has no index.html');
  });
});
