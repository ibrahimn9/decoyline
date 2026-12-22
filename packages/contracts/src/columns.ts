import { z } from 'zod';

import { idSchema, pageQuerySchema, timeSchema } from './common.ts';

/** The four states of a column (FR-COL-02). Only kept and masked columns are copied. */
export const columnStateSchema = z.enum(['needs_review', 'masked', 'kept', 'left_out']);
export type ColumnState = z.infer<typeof columnStateSchema>;

/** `GET /v1/sources/:id/tables` */
export const tableSchema = z.strictObject({
  id: idSchema,
  schema: z.string(),
  name: z.string(),
  key_columns: z.array(z.string()),
  /** From the source's statistics, so it can be old. */
  row_estimate: z.number().int(),
  /** Why it can't be copied, if so. */
  problem: z.string().nullable(),
  columns: z.number().int(),
  waiting: z.number().int(),
});
export type Table = z.infer<typeof tableSchema>;

const optionsSchema = z.record(z.string(), z.unknown());
export const maskSchema = z.strictObject({ kind: z.string(), options: optionsSchema });

/** LLD 6 §3. Never holds a value of the column: the suggestion is words and counts. */
export const columnSchema = z.strictObject({
  id: idSchema,
  table_id: idSchema,
  table: z.string(),
  name: z.string(),
  type: z.string(),
  nullable: z.boolean(),
  unique: z.boolean(),
  generated: z.boolean(),
  /** Why it can only be left out, if so. */
  problem: z.string().nullable(),
  state: columnStateSchema,
  suggestion: z
    .strictObject({
      kind: z.string(),
      confidence: z.number().int().nullable(),
      reason: z.string().nullable(),
    })
    .nullable(),
  /** The kinds of fake that fit its type. */
  masks: z.array(z.string()),
  proposed_mask: maskSchema.nullable(),
  /** The decided mask, when it is masked. */
  mask: maskSchema.nullable(),
  reason: z.string().nullable(),
  name_hits_reason: z.string().nullable(),
  decided_by: idSchema.nullable(),
  decided_at: timeSchema.nullable(),
  json_paths: z.array(z.strictObject({ path: z.string(), kind: z.string().nullable() })).nullable(),
  /** For each kind that has one, how its fake looks. Made from an invented value (ADR-027). */
  examples: z.record(z.string(), z.string()),
});
export type Column = z.infer<typeof columnSchema>;

export const columnsQuerySchema = pageQuerySchema.extend({
  /** More than other lists: the Columns screen needs all of them at once (ADR-028). */
  limit: z.coerce.number().int().min(1).max(1000).default(50),
  state: columnStateSchema.optional(),
  table: idSchema.optional(),
  /** The kind of data suggested: email, name… */
  kind: z.string().max(40).optional(),
});

const ruleFields = {
  /** The type the person saw: if it changed since, nothing is saved (BR-11). */
  for_type: z.string().min(1).max(200),
  state: columnStateSchema,
  mask_kind: z.string().max(40).nullable().optional(),
  options: optionsSchema.optional(),
  reason: z.string().max(2000).nullable().optional(),
  /** Only of a kept column: why words that are also names may be in it (BR-39). */
  name_hits_reason: z.string().max(2000).nullable().optional(),
};

/** `PUT /v1/columns/:id/rule` */
export const columnRuleSchema = z.strictObject(ruleFields);
export type ColumnRule = z.infer<typeof columnRuleSchema>;

/** `POST /v1/sources/:id/column-rules`: all or nothing (FR-COL-04). */
export const columnRulesSchema = z.strictObject({
  rules: z
    .array(z.strictObject({ column_id: idSchema, ...ruleFields }))
    .min(1)
    .max(1000)
    .refine((rules) => new Set(rules.map(({ column_id }) => column_id)).size === rules.length, {
      error: 'a column appears twice',
    }),
});

export const rulesSavedSchema = z.strictObject({
  /** Columns of the source that still need a decision. */
  waiting: z.number().int(),
  /** The next refresh will use rules that differ from those of the last one. */
  rules_changed: z.boolean(),
});
export type RulesSaved = z.infer<typeof rulesSavedSchema>;

const storedRuleSchema = z.strictObject({
  state: columnStateSchema,
  mask_kind: z.string().nullable(),
  options: optionsSchema,
  reason: z.string().nullable(),
  name_hits_reason: z.string().nullable(),
  for_type: z.string(),
});

/** `GET /v1/columns/:id/history`: the newest first. `from` is what an undo puts back. */
export const columnChangeSchema = z.strictObject({
  id: idSchema,
  at: timeSchema,
  by: z.strictObject({ id: idSchema, name: z.string() }).nullable(),
  action: z.string(),
  from: storedRuleSchema,
  to: storedRuleSchema,
});
export type ColumnChange = z.infer<typeof columnChangeSchema>;

/** `GET /v1/sources/:id/objects`: definitions that may hold personal data (FR-COL-09). */
export const objectSchema = z.strictObject({
  id: idSchema,
  kind: z.string(),
  identity: z.string(),
  reason: z.string(),
  /** Of the definition: send it back with the decision, so that a changed one isn't decided. */
  fingerprint: z.string(),
  rule: z
    .strictObject({
      keep: z.boolean(),
      reason: z.string(),
      decided_by: idSchema,
      decided_at: timeSchema,
      /** False: the definition changed since, so the decision doesn't hold. */
      current: z.boolean(),
    })
    .nullable(),
});
export type SourceObject = z.infer<typeof objectSchema>;

/** `PUT /v1/objects/:id/rule` */
export const objectRuleSchema = z.strictObject({
  fingerprint: z.string().regex(/^[0-9a-f]{2,128}$/),
  keep: z.boolean(),
  reason: z.string().min(1).max(2000),
});
