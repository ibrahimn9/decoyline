import { z } from 'zod';

/** Every code an error of the API can have, with its status and title (LLD 6 §1). */
export const PROBLEMS = {
  invalid_request: [400, 'The request isn’t valid'],
  not_signed_in: [401, 'Sign in first'],
  token_expired: [401, 'This token has expired or was revoked'],
  role_too_low: [403, 'Your role doesn’t allow this'],
  not_found: [404, 'This doesn’t exist, or you can’t see it'],
  column_changed: [409, 'The column changed since you looked at it'],
  refresh_running: [409, 'A refresh of this source is running already'],
  no_checked_refresh: [409, 'There is no checked refresh yet'],
  copy_limit_reached: [409, 'You have as many copies as allowed'],
  name_in_use: [409, 'This name is in use'],
  in_progress: [409, 'The first request with this key is still running'],
  source_can_write: [422, 'This account can change production'],
  unsupported_version: [422, 'This version of PostgreSQL isn’t supported'],
  reason_required: [422, 'Say why'],
  mask_does_not_fit: [422, 'This mask doesn’t fit the column'],
  mask_options_refused: [422, 'These options can’t be used'],
  link_cannot_be_cut: [422, 'This link can’t be cut'],
  row_limit_exceeded: [422, 'The slice has more rows than allowed'],
  key_budget_exceeded: [422, 'The slice needs more keys than allowed'],
  too_many_requests: [429, 'Too many requests'],
  not_enough_space: [507, 'There isn’t enough room for this'],
  not_ready: [503, 'Decoyline can’t work right now'],
  internal: [500, 'Something went wrong in Decoyline'],
} as const satisfies Record<string, readonly [number, string]>;

export type ProblemCode = keyof typeof PROBLEMS;

const codes = Object.keys(PROBLEMS) as [ProblemCode, ...ProblemCode[]];

/** RFC 9457. No field ever holds a value from a source: `subjects` are names of tables and columns. */
export const problemSchema = z.strictObject({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  code: z.enum(codes),
  detail: z.string(),
  subjects: z.array(z.string()),
  request_id: z.string(),
});
export type Problem = z.infer<typeof problemSchema>;

/** A placeholder until a domain is chosen (LLD 6 §1). */
export const problemType = (code: ProblemCode): string =>
  `https://decoyline.dev/problems/${code.replaceAll('_', '-')}`;
