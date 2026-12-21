import { once } from 'node:events';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from '@prometheus-io/client';
import type { Logger } from 'pino';

export { Counter, Gauge, Histogram, Registry };

/** Memory, processor time and event loop of this process, beside what it adds itself. */
export function processRegistry(): Registry {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  return registry;
}

/** For a check that must answer soon, whatever it waits for. */
export async function answersWithin(ms: number, check: () => Promise<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, ms);
  });
  try {
    return await Promise.race([check().then(() => true), late]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export interface MetricsServerOptions {
  /** 0 takes any free port, for tests. */
  port: number;
  registry: Registry;
  /** Runs before every answer of `/metrics`, for numbers that are read and not counted. */
  beforeMetrics?: () => Promise<void>;
  /** Whether this process can do its work now. */
  isReady: () => Promise<boolean>;
  logger: Logger;
}

/**
 * `/metrics`, `/healthz` and `/readyz` on a port of their own, so that a proxy which publishes the
 * API never publishes them (LLD 6 §2). They need no sign-in: the port belongs inside the network.
 */
export async function startMetricsServer({
  port,
  registry,
  beforeMetrics,
  isReady,
  logger,
}: MetricsServerOptions): Promise<{ port: number; stop: () => Promise<void> }> {
  const answer = async (path: string, response: ServerResponse): Promise<void> => {
    const send = (status: number, type: string, body: string) => {
      response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }).end(body);
    };
    if (path === '/metrics') {
      await beforeMetrics?.();
      send(200, registry.contentType, await registry.metrics());
    } else if (path === '/healthz') send(200, 'application/json', '{"status":"ok"}');
    else if (path === '/readyz') {
      const ready = await isReady();
      send(ready ? 200 : 503, 'application/json', `{"status":"${ready ? 'ok' : 'not_ready'}"}`);
    } else send(404, 'text/plain', 'not found');
  };
  const server = createServer((request, response) => {
    const path = request.url?.split('?')[0] ?? '';
    answer(request.method === 'GET' ? path : '', response).catch((error: unknown) => {
      logger.warn({ err: error }, 'could not answer a request for metrics');
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  server.listen(port, '0.0.0.0');
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    stop: async () => {
      const closed = once(server, 'close');
      server.close();
      // A scraper keeps its connection open between two visits.
      server.closeAllConnections();
      await closed;
    },
  };
}
