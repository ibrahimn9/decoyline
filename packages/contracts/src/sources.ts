import { z } from 'zod';

import { idSchema, roleSchema, timeSchema } from './common.ts';
import { scheduleSchema } from './schedule.ts';
import { limitsShape } from './settings.ts';

/** Limits and fakes of one source (tech spec §4). What is left out has its default. */
export const sourceSettingsSchema = z.strictObject({
  ...limitsShape,
  language: z.enum(['en', 'fr', 'ar']).optional(),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
});
export type SourceSettings = z.infer<typeof sourceSettingsSchema>;

const changeSettingsShape = z.strictObject(
  Object.fromEntries(
    Object.entries(sourceSettingsSchema.shape).map(([name, field]) => [
      name,
      field.unwrap().nullable().optional(),
    ]),
  ) as {
    [K in keyof typeof sourceSettingsSchema.shape]: z.ZodOptional<
      z.ZodNullable<ReturnType<(typeof sourceSettingsSchema.shape)[K]['unwrap']>>
    >;
  },
);

export const tlsModeSchema = z.enum(['verify-full', 'verify-ca', 'require', 'disable']);

const addressFields = {
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65_535),
  database: z.string().min(1).max(63),
  username: z.string().min(1).max(63),
  tls_mode: tlsModeSchema,
  /** PEM: the certificate that vouches for the server's, when it isn't a public one. */
  tls_authority: z.string().max(20_000).nullable(),
};
const ADDRESS = Object.keys(addressFields) as (keyof typeof addressFields)[];

export const sourceNameSchema = z.string().trim().min(1).max(100);

/** The password is sealed for the worker as soon as it arrives, and never shown again. */
export const createSourceSchema = z.strictObject({
  name: sourceNameSchema,
  ...addressFields,
  tls_mode: tlsModeSchema.default('verify-full'),
  tls_authority: addressFields.tls_authority.default(null),
  password: z.string().min(1).max(1000),
  settings: sourceSettingsSchema.default({}),
});
export type CreateSource = z.infer<typeof createSourceSchema>;

/** A password is tied to its address (ADR-018): changing the address needs it again. */
export const changeSourceSchema = z
  .strictObject({
    name: sourceNameSchema.optional(),
    host: addressFields.host.optional(),
    port: addressFields.port.optional(),
    database: addressFields.database.optional(),
    username: addressFields.username.optional(),
    tls_mode: tlsModeSchema.optional(),
    tls_authority: addressFields.tls_authority.optional(),
    password: z.string().min(1).max(1000).optional(),
    /** Each one replaces the one before; null takes it away, so the default applies again. */
    settings: changeSettingsShape.optional(),
    /** Five-field cron in UTC; null: refreshes are started by hand only (ADR-026). */
    schedule: scheduleSchema.nullable().optional(),
  })
  .refine((change) => Object.keys(change).length > 0, 'nothing to change')
  .refine(
    (change) =>
      change.password !== undefined || ADDRESS.every((field) => change[field] === undefined),
    { error: 'a new address needs the password again', path: ['password'] },
  );
export type ChangeSource = z.infer<typeof changeSourceSchema>;

/** `DELETE /v1/sources/:id`: the name, typed again, so that the wrong one isn't removed. */
export const removeSourceSchema = z.strictObject({ name: z.string() });

export const readErrorSchema = z.strictObject({
  code: z.string(),
  message: z.string(),
  problems: z.array(z.strictObject({ problem: z.string(), fix: z.string().nullable() })),
});

export const sourceSchema = z.strictObject({
  id: idSchema,
  name: z.string(),
  /** `new`: never read; `failed`: the last reading failed, the one before still counts. */
  state: z.enum(['new', 'ready', 'failed']),
  server_version: z.number().int().nullable(),
  checked_at: timeSchema.nullable(),
  read_error: readErrorSchema.nullable(),
  /** Columns that wait for a decision. */
  waiting: z.number().int(),
  latest_refresh: z
    .strictObject({
      id: idSchema,
      state: z.string(),
      data_as_of: timeSchema.nullable(),
      finished_at: timeSchema.nullable(),
    })
    .nullable(),
  /** When refreshes start by themselves, as cron in UTC; null: only by hand. */
  schedule: z.string().nullable(),
  role: z.enum([...roleSchema.options, 'admin']),
  created_at: timeSchema,
  /** For admins only. */
  address: z
    .strictObject({ ...addressFields, has_tls_authority: z.boolean() })
    .omit({ tls_authority: true })
    .optional(),
  settings: sourceSettingsSchema.optional(),
});
export type Source = z.infer<typeof sourceSchema>;

export const problemsSchema = z.strictObject({
  read_error: readErrorSchema.nullable(),
  /** Objects that won't be copied, with the reason (FR-SRC-04). */
  not_copied: z.array(z.strictObject({ kind: z.string(), name: z.string(), reason: z.string() })),
  tables: z.array(z.strictObject({ id: idSchema, table: z.string(), problem: z.string() })),
  columns: z.array(
    z.strictObject({ id: idSchema, table: z.string(), column: z.string(), problem: z.string() }),
  ),
});

export const tokenSchema = z.strictObject({
  id: idSchema,
  name: z.string(),
  role: roleSchema,
  /** Shown in lists, such as dl_7Kq2. */
  prefix: z.string(),
  expires_at: timeSchema,
  revoked: z.boolean(),
  created_by: idSchema,
  created_at: timeSchema,
});

export const createTokenSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  role: roleSchema.default('developer'),
  expires_in_days: z.number().int().min(1).max(365).default(90),
});

/** The token is in this answer and nowhere else (FR-API-02). */
export const newTokenSchema = z.strictObject({ ...tokenSchema.shape, token: z.string() });
