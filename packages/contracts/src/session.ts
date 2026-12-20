import { z } from 'zod';

import { idSchema, roleSchema } from './common.ts';

/** Long enough to resist guessing; the upper bound keeps Argon2 from being used against us. */
export const passwordSchema = z.string().min(12).max(200);
export const emailSchema = z.email().max(254);
export const personNameSchema = z.string().trim().min(1).max(100);

export const signInSchema = z.strictObject({ email: emailSchema, password: z.string().max(200) });
export type SignIn = z.infer<typeof signInSchema>;

/** `POST /v1/invitations/:token`. The first admin also gives their email. */
export const acceptInvitationSchema = z.strictObject({
  password: passwordSchema,
  name: personNameSchema.optional(),
  email: emailSchema.optional(),
});
export type AcceptInvitation = z.infer<typeof acceptInvitationSchema>;

export const sessionSchema = z.strictObject({
  person: z.strictObject({
    id: idSchema,
    email: z.string(),
    name: z.string(),
    is_admin: z.boolean(),
  }),
  /** An admin sees every source, as an admin. */
  sources: z.array(
    z.strictObject({
      id: idSchema,
      name: z.string(),
      role: z.enum([...roleSchema.options, 'admin']),
    }),
  ),
});
export type Session = z.infer<typeof sessionSchema>;
