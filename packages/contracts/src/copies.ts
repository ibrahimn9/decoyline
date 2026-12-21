import { z } from 'zod';

import { idSchema, pageQuerySchema, timeSchema } from './common.ts';

export const copyStateSchema = z.enum([
  'requested',
  'ready',
  'closed',
  'failed',
  'expired',
  'deleted',
]);

/** LLD 6 §3. The password is in the first answer only: we don't store it (FR-CPY-02). */
export const copySchema = z.strictObject({
  id: idSchema,
  source_id: idSchema,
  name: z.string(),
  state: copyStateSchema,
  shared: z.boolean(),
  owner_id: idSchema.nullable(),
  token_id: idSchema.nullable(),
  /** The name of the person or of the token. */
  owner_name: z.string(),
  refresh_id: idSchema.nullable(),
  /** How old its data is: when the source was read (BR-40). */
  data_as_of: timeSchema.nullable(),
  size_bytes: z.number().int().nullable(),
  /** Rows it started with. */
  rows: z.number().int().nullable(),
  expires_at: timeSchema,
  created_at: timeSchema,
  /** Why it is closed or failed, in our words. */
  why: z.string().nullable(),
  reset_requested: z.boolean(),
  connection: z.strictObject({
    host: z.string(),
    port: z.number().int(),
    database: z.string(),
    user: z.string(),
    password: z.string().optional(),
  }),
});
export type Copy = z.infer<typeof copySchema>;

const nameSchema = z
  .string()
  .trim()
  .min(1)
  .max(63)
  .regex(/^[\p{L}\p{N} ._-]+$/u, 'letters, digits, spaces, dots, dashes and underscores');

/** `2h`, `3d`: from now. */
const durationSchema = z.string().regex(/^[1-9][0-9]{0,3}[hd]$/);

/** `POST /v1/sources/:id/copies` (FR-CPY-01). Left out, the expiry is the source's usual one. */
export const createCopySchema = z
  .strictObject({
    name: nameSchema,
    shared: z.boolean().default(false),
    expires_at: timeSchema.optional(),
    expires_in: durationSchema.optional(),
  })
  .refine((copy) => copy.expires_at === undefined || copy.expires_in === undefined, {
    error: 'give expires_at or expires_in, not both',
    path: ['expires_in'],
  });

/** `PATCH /v1/copies/:id` (FR-CPY-05, FR-CPY-08) */
export const changeCopySchema = z
  .strictObject({
    name: nameSchema.optional(),
    shared: z.boolean().optional(),
    expires_at: timeSchema.optional(),
    expires_in: durationSchema.optional(),
  })
  .refine((change) => Object.keys(change).length > 0, 'nothing to change')
  .refine((change) => change.expires_at === undefined || change.expires_in === undefined, {
    error: 'give expires_at or expires_in, not both',
    path: ['expires_in'],
  });

/** `?wait=60`: wait up to this many seconds for the work to finish (LLD 6 §1). */
export const waitQuerySchema = z.strictObject({
  wait: z.coerce.number().int().min(0).max(60).optional(),
});

export const copiesQuerySchema = pageQuerySchema;

/** A duration of the API as milliseconds. */
export function durationMs(text: string): number {
  const amount = Number(text.slice(0, -1));
  return amount * (text.endsWith('d') ? 86_400_000 : 3_600_000);
}
