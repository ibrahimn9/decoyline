import { z } from 'zod';

/** `GET /healthz` (LLD 6): the process answers. */
export const healthSchema = z.strictObject({ status: z.literal('ok') });
export type Health = z.infer<typeof healthSchema>;

export * from './common.ts';
export * from './problems.ts';
export * from './session.ts';
export * from './people.ts';
export * from './sources.ts';
export * from './columns.ts';
export * from './slices.ts';
export * from './refreshes.ts';
export * from './copies.ts';
export * from './settings.ts';
export * from './history.ts';
export * from './schedule.ts';
