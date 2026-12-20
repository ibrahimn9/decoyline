import { z } from 'zod';

import { idSchema, timeSchema } from './common.ts';

/** `GET /v1/sources/:id/slice`; null until one is chosen. */
export const sliceSchema = z
  .strictObject({
    root_table_id: idSchema,
    root: z.string(),
    /** Percent of the root table's rows. */
    share: z.number(),
    row_limit: z.number().int(),
    /** How many rows are always included. Which ones is sealed for the worker (FR-SLC-02). */
    always_include: z.number().int(),
  })
  .nullable();
export type Slice = z.infer<typeof sliceSchema>;

/** `PUT /v1/sources/:id/slice` */
export const saveSliceSchema = z.strictObject({
  root_table_id: idSchema,
  share: z.number().min(0.1).max(100),
  row_limit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(50_000_000),
  /**
   * Keys of rows to always include, each with a text per key column. Null: none. Left out: those
   * of before stay, unless the root table changes.
   */
  always_include: z
    .array(z.array(z.string().max(500)).min(1).max(32))
    .max(10_000)
    .nullable()
    .optional(),
});

export const linkModeSchema = z.enum(['follow', 'required', 'soft', 'cut']);
const onlyWhenSchema = z.strictObject({
  column: z.string().min(1).max(63),
  equals: z.string().max(500),
});

/** `GET /v1/sources/:id/links` */
export const linkSchema = z.strictObject({
  id: idSchema,
  child_table_id: idSchema,
  child: z.string(),
  child_columns: z.array(z.string()),
  parent_table_id: idSchema,
  parent: z.string(),
  parent_columns: z.array(z.string()),
  only_when: onlyWhenSchema.nullable(),
  /** False: a reviewer added it. */
  declared: z.boolean(),
  nullable: z.boolean(),
  indexed: z.boolean(),
  /** Null: its default. */
  mode: linkModeSchema.nullable(),
});
export type Link = z.infer<typeof linkSchema>;

const columnNames = z.array(z.string().min(1).max(63)).min(1).max(32);

/** `POST /v1/sources/:id/links` (FR-SLC-05) */
export const addLinkSchema = z.strictObject({
  child_table_id: idSchema,
  child_columns: columnNames,
  parent_table_id: idSchema,
  parent_columns: columnNames,
  only_when: onlyWhenSchema.nullable().default(null),
});

/** `PUT /v1/links/:id/rule` (FR-SLC-06) */
export const linkRuleSchema = z.strictObject({ mode: linkModeSchema.nullable() });

const tableNameSchema = z.strictObject({ schema: z.string(), name: z.string() });
const noteSchema = z.strictObject({ code: z.string(), message: z.string() });

/** What a plan found (LLD 3 §5): names, counts and reasons, never a key. */
export const planResultSchema = z.strictObject({
  data_as_of: timeSchema,
  root: tableNameSchema,
  share: z.number(),
  rows: z.number().int(),
  bytes: z.number().int(),
  problems: z.array(noteSchema),
  warnings: z.array(noteSchema),
  tables: z.array(
    z.strictObject({
      schema: z.string(),
      name: z.string(),
      rows: z.number().int(),
      estimate: z.number().int(),
      reason: z.string(),
      through: z.array(z.string()),
    }),
  ),
  links: z.array(
    z.strictObject({
      child: tableNameSchema,
      parent: tableNameSchema,
      child_columns: z.array(z.string()),
      parent_columns: z.array(z.string()),
      only_when: onlyWhenSchema.nullable(),
      mode: linkModeSchema,
      chosen: z.boolean(),
      added: z.number().int(),
      filled: z.number().int(),
      emptied: z.number().int(),
    }),
  ),
  most_rows_through: z.string().nullable(),
  left_out: z.array(z.strictObject({ kind: z.string(), name: z.string(), reason: z.string() })),
});

/** `POST /v1/sources/:id/plans`, `GET /v1/plans/:id` */
export const planSchema = z.strictObject({
  id: idSchema,
  state: z.enum(['queued', 'running', 'done', 'failed']),
  created_at: timeSchema,
  finished_at: timeSchema.nullable(),
  error: z.string().nullable(),
  result: planResultSchema.nullable(),
});
export type PlanAnswer = z.infer<typeof planSchema>;
