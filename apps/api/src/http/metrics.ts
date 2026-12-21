import { Histogram } from '@decoyline/runtime';
import type { Registry } from '@decoyline/runtime';

/** Up to a minute: a request may wait for its copy (`?wait=60`). */
const SECONDS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 10, 30, 65];

export type RequestTimes = Histogram<'method' | 'route' | 'status'>;

/** The route as the endpoint table writes it, never the address: that can hold a secret. */
export const requestTimes = (registry: Registry): RequestTimes =>
  new Histogram({
    name: 'decoyline_http_request_seconds',
    help: 'How long requests took, by route and status',
    labelNames: ['method', 'route', 'status'],
    buckets: SECONDS,
    registers: [registry],
  });
