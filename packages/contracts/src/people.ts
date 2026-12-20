import { z } from 'zod';

import { idSchema, roleSchema, timeSchema } from './common.ts';
import { emailSchema, personNameSchema } from './session.ts';

export const personSchema = z.strictObject({
  id: idSchema,
  /** Empty only for the first admin, until they use their link. */
  email: z.string().nullable(),
  name: z.string(),
  is_admin: z.boolean(),
  disabled: z.boolean(),
  /** Has used an invitation. */
  joined: z.boolean(),
  created_at: timeSchema,
  roles: z.array(z.strictObject({ source_id: idSchema, role: roleSchema })),
});
export type Person = z.infer<typeof personSchema>;

export const invitePersonSchema = z.strictObject({
  email: emailSchema,
  name: personNameSchema,
  is_admin: z.boolean().default(false),
});

/** The link is in this answer and nowhere else (FR-USR-02). */
export const invitationSchema = z.strictObject({
  person: personSchema,
  link: z.url(),
  expires_at: timeSchema,
});

export const changePersonSchema = z
  .strictObject({
    name: personNameSchema.optional(),
    is_admin: z.boolean().optional(),
    disabled: z.boolean().optional(),
  })
  .refine((change) => Object.keys(change).length > 0, 'nothing to change');

/** `PUT /v1/sources/:id/roles/:personId`. Null takes the role away. */
export const roleChangeSchema = z.strictObject({ role: roleSchema.nullable() });
