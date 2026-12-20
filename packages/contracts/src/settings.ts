import { z } from 'zod';

/**
 * Each limit: its value when nobody set one, and the highest anybody may set. The worker, the API
 * and migrations 0009 and 0016 use these numbers (FR-CPY-05, FR-CPY-07, NFR-SEC-06).
 */
export const LIMITS = {
  /** Connections to the source at once. */
  connections: { usual: 4, most: 16 },
  /** Minutes a refresh may read the source. */
  minutes: { usual: 60, most: 24 * 60 },
  /** Chosen keys a slice may hold: each takes 20 bytes or more (LLD 3 §4). */
  keys: { usual: 20_000_000, most: 500_000_000 },
  /** Fingerprints a leak check may hold. */
  fingerprints: { usual: 50_000_000, most: 200_000_000 },
  /** Copies a person or token may have of one source. */
  copies: { usual: 3, most: 1000 },
  /** Days a copy lives when nobody says. */
  days: { usual: 7, most: 365 },
  /** Days a copy may live at most. */
  most_days: { usual: 30, most: 365 },
} as const satisfies Record<string, { usual: number; most: number }>;

export type LimitName = keyof typeof LIMITS;
export const LIMIT_NAMES = Object.keys(LIMITS) as [LimitName, ...LimitName[]];

const limitValue = (name: LimitName) => z.number().int().min(1).max(LIMITS[name].most);

/** The limits of a source, or the defaults: each one may be left out. */
export const limitsShape = Object.fromEntries(
  LIMIT_NAMES.map((name) => [name, limitValue(name).optional()]),
) as { [K in LimitName]: z.ZodOptional<z.ZodNumber> };

const limitInfoSchema = z.strictObject({
  /** What a source that sets nothing gets. */
  value: z.number().int(),
  /** False: the built-in value, as nobody chose another. */
  chosen: z.boolean(),
  built_in: z.number().int(),
  most: z.number().int(),
});

/** `GET /v1/settings`: the default of each limit, for sources that set none (ADR-026). */
export const settingsSchema = z.strictObject({
  limits: z.strictObject(
    Object.fromEntries(LIMIT_NAMES.map((name) => [name, limitInfoSchema])) as {
      [K in LimitName]: typeof limitInfoSchema;
    },
  ),
});
export type Settings = z.infer<typeof settingsSchema>;

/** `PATCH /v1/settings`: null gives a limit back its built-in value. */
export const changeSettingsSchema = z.strictObject({
  limits: z
    .strictObject(
      Object.fromEntries(
        LIMIT_NAMES.map((name) => [name, limitValue(name).nullable().optional()]),
      ) as { [K in LimitName]: z.ZodOptional<z.ZodNullable<z.ZodNumber>> },
    )
    .refine((limits) => Object.keys(limits).length > 0, 'nothing to change'),
});
