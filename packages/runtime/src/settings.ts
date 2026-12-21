import { z } from 'zod';

const postgresUrl = z.url({ protocol: /^postgres(ql)?$/, error: 'must be a postgres:// URL' });
const port = z.coerce.number().int().min(1).max(65_535);

/** The settings of tech spec §4. */
const fields = {
  DATABASE_URL: postgresUrl,
  DATABASE_MIGRATE_URL: postgresUrl,
  DATABASE_API_PASSWORD: z.string().min(1),
  DATABASE_WORKER_PASSWORD: z.string().min(1),
  SEAL_PRIVATE_KEY_FILE: z.string().min(1),
  COPIES_URL: postgresUrl,
  // The tenth that is kept free has to hold PostgreSQL's transaction log: 1 GB by default.
  COPIES_DISK_GB: z.coerce.number().min(10),
  PG_TOOLS_DIR: z.string().min(1).default('/usr/lib/postgresql'),
  /** Printed by `pnpm keys:create`: 32 bytes in base64. */
  SEAL_PUBLIC_KEY: z
    .base64()
    .refine((text) => Buffer.from(text, 'base64').length === 32, 'must be 32 bytes in base64')
    .transform((text) => new Uint8Array(Buffer.from(text, 'base64'))),
  PUBLIC_URL: z.url({ protocol: /^https?$/, error: 'must be an http:// or https:// URL' }),
  COPIES_PUBLIC_HOST: z.string().min(1),
  COPIES_PUBLIC_PORT: port.default(5432),
  PORT: port,
  /** The built interface; not set: the api serves only itself (ADR-027). */
  WEB_DIR: z.string().min(1).optional(),
  METRICS_PORT: port,
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
} as const;

type Field = keyof typeof fields;

export function settingsSchema<K extends Field>(
  ...names: K[]
): z.ZodObject<Pick<typeof fields, K>> {
  return z.object(
    Object.fromEntries(names.map((name) => [name, fields[name]])) as Pick<typeof fields, K>,
  );
}

export class InvalidSettingsError extends Error {
  override readonly name = 'InvalidSettingsError';
}

type Environment = Record<string, string | undefined>;

/**
 * Reads the settings or throws. The message names variables and rules, never values: many of
 * them are secrets.
 */
export function readSettings<S extends z.ZodType>(
  schema: S,
  environment: Environment = process.env,
  options: { forbidden?: readonly string[] } = {},
): z.output<S> {
  // An empty variable counts as not set.
  const input = Object.fromEntries(Object.entries(environment).filter(([, v]) => v !== ''));
  const problems = (options.forbidden ?? [])
    .filter((name) => input[name] !== undefined)
    .map((name) => `  ${name}: must not be given to this process`);

  const result = schema.safeParse(input);
  if (result.success && problems.length === 0) return result.data;

  for (const issue of result.error?.issues ?? []) {
    const name = issue.path.map(String).join('.');
    problems.push(`  ${name}: ${name in input ? issue.message : 'is required'}`);
  }
  throw new InvalidSettingsError(['Invalid settings:', ...problems].join('\n'));
}

/** For a process's first line: print the problem and stop. */
export function settingsOrExit<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof InvalidSettingsError)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
