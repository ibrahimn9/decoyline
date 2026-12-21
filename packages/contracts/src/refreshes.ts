import { z } from 'zod';

import { idSchema, timeSchema } from './common.ts';

export const refreshStateSchema = z.enum([
  'queued',
  'reading',
  'building',
  'checking',
  'released',
  'failed',
  'cancelled',
  'retired',
  'withdrawn',
]);

/** `GET /v1/sources/:id/refreshes` (FR-REF-02) */
export const refreshSchema = z.strictObject({
  id: idSchema,
  source_id: idSchema,
  state: refreshStateSchema,
  /** One of the steps of LLD 5 §1, while it runs. */
  step: z.string().nullable(),
  rules_version: z.number().int(),
  /** The moment the source was read: a copy's data is this old (BR-40). */
  data_as_of: timeSchema.nullable(),
  size_bytes: z.number().int().nullable(),
  /** Columns that waited for a decision when it started: they were left out. */
  waiting_columns: z.number().int(),
  /** Who started it. Neither a person nor a token: the schedule. */
  started_by: idSchema.nullable(),
  token_id: idSchema.nullable(),
  /** The name of that person or token; null for the schedule. */
  starter_name: z.string().nullable(),
  created_at: timeSchema,
  finished_at: timeSchema.nullable(),
  /** Names the step, table and column, never a value (FR-REF-07). */
  error: z.strictObject({ step: z.string().nullable(), message: z.string() }).nullable(),
  cancel_requested: z.boolean(),
  withdrawn_reason: z.string().nullable(),
  /** Null until the leak check ran. */
  check_passed: z.boolean().nullable(),
  /** Rows of the copies made from it, counted by the leak check. */
  rows: z.number().int().nullable(),
});
export type Refresh = z.infer<typeof refreshSchema>;

/** `GET /v1/refreshes/:id`: with the progress of each table (FR-REF-03). */
export const refreshDetailSchema = refreshSchema.extend({
  tables: z.array(
    z.strictObject({
      table: z.string(),
      rows_chosen: z.number().int(),
      rows_read: z.number().int(),
      rows_loaded: z.number().int(),
      links_emptied: z.number().int(),
    }),
  ),
});
export type RefreshDetail = z.infer<typeof refreshDetailSchema>;

/** `POST /v1/refreshes/:id/withdraw` (FR-CHK-07) */
export const withdrawSchema = z.strictObject({ reason: z.string().trim().min(1).max(2000) });
export const withdrawnSchema = z.strictObject({
  refresh: refreshDetailSchema,
  copies_closed: z.number().int(),
});

const placeCount = z.strictObject({ place: z.string(), count: z.number().int() });

/**
 * `GET /v1/refreshes/:id/check` (FR-CHK-05): places and counts, never a value (BR-31). It says
 * what was found, or that no original value was found, and what it can't see.
 */
export const checkReportSchema = z.strictObject({
  refresh_id: idSchema,
  passed: z.boolean(),
  checked_at: timeSchema,
  findings: z.array(
    z.strictObject({
      kind: z.string(),
      place: z.string(),
      message: z.string(),
      count: z.number().int(),
    }),
  ),
  columns: z.strictObject({
    masked: z.number().int(),
    kept: z.number().int(),
    left_out: z.number().int(),
    computed: z.number().int(),
  }),
  rows: z.number().int(),
  values: z.number().int(),
  originals: z.strictObject({
    fingerprints: z.number().int(),
    searched: z.number().int(),
    short: z.number().int(),
    common: z.number().int(),
  }),
  allowed: z.array(placeCount),
  notes: z.array(z.string()),
  json_losses: z.array(
    z.strictObject({ place: z.string(), values: z.number().int(), keys: z.number().int() }),
  ),
  emptied_links: z.array(z.strictObject({ table: z.string(), count: z.number().int() })),
  left_out: z.array(z.strictObject({ kind: z.string(), name: z.string(), reason: z.string() })),
  limits: z.string(),
});
export type CheckReport = z.infer<typeof checkReportSchema>;

export const checkQuerySchema = z.strictObject({
  /** `1`: as a file to keep. */
  download: z.enum(['0', '1']).optional(),
});
