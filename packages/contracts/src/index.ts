import { z } from 'zod';

/** `GET /healthz` (LLD 6): the process answers. */
export const healthSchema = z.strictObject({ status: z.literal('ok') });
export type Health = z.infer<typeof healthSchema>;
