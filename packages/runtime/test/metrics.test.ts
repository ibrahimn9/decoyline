import { afterEach, describe, expect, it, vi } from 'vitest';

import { answersWithin, createLogger, Gauge, Registry, startMetricsServer } from '../src/index.ts';
import type { MetricsServerOptions } from '../src/index.ts';

const lines: string[] = [];
const logger = createLogger({
  service: 'worker',
  destination: { write: (line: string) => void lines.push(line) },
});
let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

async function start(options: Partial<MetricsServerOptions> = {}) {
  const server = await startMetricsServer({
    port: 0,
    registry: new Registry(),
    isReady: () => Promise.resolve(true),
    logger,
    ...options,
  });
  stop = server.stop;
  return (path: string, method = 'GET') =>
    fetch(`http://127.0.0.1:${server.port}${path}`, { method });
}

describe('the metrics port (NFR-OPS-02)', () => {
  it('reads what must be read, then answers in the text format of Prometheus', async () => {
    const registry = new Registry();
    const age = new Gauge({ name: 'age', help: 'An age', registers: [registry] });
    const get = await start({
      registry,
      beforeMetrics: () => {
        age.set(7);
        return Promise.resolve();
      },
    });
    const answer = await get('/metrics');
    expect(answer.status).toBe(200);
    expect(answer.headers.get('content-type')).toContain('text/plain');
    expect(await answer.text()).toContain('\nage 7\n');
  });

  it('is alive while it isn’t ready', async () => {
    const isReady = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false);
    isReady.mockResolvedValue(true);
    const get = await start({ isReady });
    expect((await get('/healthz')).status).toBe(200);
    expect((await get('/readyz')).status).toBe(503);
    expect((await get('/readyz')).status).toBe(200);
  });

  it('answers nothing else, and goes on after a failure', async () => {
    const get = await start({ beforeMetrics: () => Promise.reject(new Error('broken')) });
    expect((await get('/v1/people')).status).toBe(404);
    expect((await get('/metrics', 'POST')).status).toBe(404);
    expect((await get('/metrics')).status).toBe(500);
    expect((await get('/healthz')).status).toBe(200);
    expect(lines.join('')).toContain('could not answer a request for metrics');
  });
});

describe('answersWithin', () => {
  it('is false for a failure and for a late answer', async () => {
    expect(await answersWithin(1_000, () => Promise.resolve('yes'))).toBe(true);
    expect(await answersWithin(1_000, () => Promise.reject(new Error('no')))).toBe(false);
    expect(await answersWithin(10, () => new Promise(() => undefined))).toBe(false);
  });
});
