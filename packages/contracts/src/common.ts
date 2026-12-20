import { z } from 'zod';

export const idSchema = z.uuid();
/** Times are UTC, in ISO 8601 (LLD 6 §1). */
export const timeSchema = z.iso.datetime();

export const roleSchema = z.enum(['developer', 'reviewer']);
export type Role = z.infer<typeof roleSchema>;

/** `?limit=50&after=<id>` (LLD 6 §1). */
export const pageQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  after: idSchema.optional(),
});
export type PageQuery = z.infer<typeof pageQuerySchema>;

export const pageSchema = <T extends z.ZodType>(item: T) =>
  z.strictObject({ items: z.array(item), next: idSchema.nullable() });

export const emptySchema = z.strictObject({});
