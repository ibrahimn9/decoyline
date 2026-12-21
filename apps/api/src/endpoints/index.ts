import { healthSchema } from '@decoyline/contracts';
import { ping } from '@decoyline/db';
import { answersWithin } from '@decoyline/runtime';

import { endpoint } from '../http/endpoint.ts';
import type { Endpoint } from '../http/endpoint.ts';
import { ProblemError } from '../http/problem.ts';
import { columnEndpoints } from './columns.ts';
import { copyEndpoints } from './copies.ts';
import { peopleEndpoints } from './people.ts';
import { refreshEndpoints } from './refreshes.ts';
import { sessionEndpoints } from './session.ts';
import { settingEndpoints } from './settings.ts';
import { sliceEndpoints } from './slices.ts';
import { sourceEndpoints } from './sources.ts';

const health = endpoint({
  method: 'GET',
  path: '/healthz',
  summary: 'The process answers',
  access: 'public',
  answer: healthSchema,
  handle: () => Promise.resolve({ status: 'ok' as const }),
});

const ready = endpoint({
  method: 'GET',
  path: '/readyz',
  summary: 'The process can do its work: our database answers',
  access: 'public',
  answer: healthSchema,
  handle: async ({ deps }) => {
    if (await answersWithin(2_000, () => ping(deps.pool))) return { status: 'ok' as const };
    throw new ProblemError('not_ready', 'Our database doesn’t answer.');
  },
});

/** Every endpoint of LLD 6 §2. A route that isn't here doesn't exist (ADR-026). */
export const ENDPOINTS: readonly Endpoint[] = [
  health,
  ready,
  ...sessionEndpoints,
  ...peopleEndpoints,
  ...sourceEndpoints,
  ...columnEndpoints,
  ...sliceEndpoints,
  ...refreshEndpoints,
  ...copyEndpoints,
  ...settingEndpoints,
];
