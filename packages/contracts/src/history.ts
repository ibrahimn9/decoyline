import { z } from 'zod';

import { idSchema, timeSchema } from './common.ts';

/**
 * `GET /v1/sources/:id/history` (FR-HIS-01): who did what, the newest first. `subject` names a
 * table, a column, a copy or a person, never a value of a source. Nobody: the schedule or the
 * worker.
 */
export const historyEntrySchema = z.strictObject({
  id: idSchema,
  at: timeSchema,
  action: z.string(),
  subject: z.string(),
  by: z
    .union([
      z.strictObject({ kind: z.literal('person'), id: idSchema, name: z.string() }),
      z.strictObject({ kind: z.literal('token'), id: idSchema, name: z.string() }),
    ])
    .nullable(),
  details: z.record(z.string(), z.unknown()),
});
export type HistoryEntry = z.infer<typeof historyEntrySchema>;
