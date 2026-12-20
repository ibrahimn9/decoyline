import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';

import { projectConfigs } from './eslint-rules.ts';

// Type-aware rules are left out: they need files on disk inside a tsconfig. The rules under test
// only look at syntax, so the file names below don't have to exist.
const eslint = new ESLint({
  cwd: process.cwd(),
  overrideConfigFile: true,
  overrideConfig: [
    { files: ['**/*.ts'], languageOptions: { parser: tseslint.parser } },
    ...projectConfigs,
  ],
});

async function problems(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).map((m) => `${m.ruleId ?? 'parse'}: ${m.message}`);
}

const importing = (name: string) => `import x from '${name}';`;

describe('import rules (tech spec §2)', () => {
  it.each(['detect', 'slice', 'mask'])('keeps engine/%s pure', async (module) => {
    const file = `packages/engine/src/${module}/x.ts`;
    const banned = [
      ...['pg', 'pg-copy-streams', 'kysely', 'node:fs', 'fs', 'fs/promises', 'node:timers'].map(
        importing,
      ),
      importing('../copy/stream.ts'),
      "import { randomBytes } from 'node:crypto';",
      "import * as crypto from 'node:crypto';",
      'export const a = Date.now();',
      'export const a = new Date();',
      'export const a = Math.random();',
      'export const a = performance.now();',
      'export const a = crypto.randomUUID();',
      "export const a = await import('pg');",
    ];
    for (const code of banned) {
      expect(await problems(file, code), code).toEqual([expect.stringMatching(/are pure/)]);
    }
    const allowed = [
      "import { createHmac } from 'node:crypto';",
      importing('./words.ts'),
      "export const a = new Date('1970-01-01');",
    ];
    for (const code of allowed) expect(await problems(file, code), code).toEqual([]);
  });

  it('lets only the impure engine modules use a driver', async () => {
    expect(await problems('packages/engine/src/copy/x.ts', importing('pg'))).toEqual([]);
    expect(await problems('packages/engine/src/copy/x.ts', importing('@nestjs/core'))).toEqual([
      expect.stringMatching(/no framework/),
    ]);
  });

  it('lets only detection and masking open an original value', async () => {
    const code = "import { reveal } from '../original.ts';";
    for (const module of ['structure', 'copy', 'slice']) {
      expect(await problems(`packages/engine/src/${module}/x.ts`, code), module).toEqual([
        expect.stringMatching(/may open an original value/),
      ]);
    }
    for (const module of ['detect', 'mask']) {
      expect(await problems(`packages/engine/src/${module}/x.ts`, code), module).toEqual([]);
    }
    const wrapping = "import { Original } from '../original.ts';";
    expect(await problems('packages/engine/src/structure/x.ts', wrapping)).toEqual([]);
  });

  it('lets the API import nothing from the engine except sql', async () => {
    const file = 'apps/api/src/x.ts';
    expect(await problems(file, importing('@decoyline/engine/sql'))).toEqual([]);
    for (const name of ['', '/copy', '/structure', '/check', '/secrets', '/sql/other']) {
      expect(await problems(file, importing(`@decoyline/engine${name}`)), name).toEqual([
        expect.stringMatching(/can't reach a source or open secrets/),
      ]);
    }
    expect(await problems(file, importing('@decoyline/runtime'))).toEqual([]);
    expect(await problems(file, importing('@decoyline/runtime/secrets'))).toHaveLength(1);
    expect(await problems('apps/worker/src/x.ts', importing('@decoyline/engine/copy'))).toEqual([]);
  });

  it('lets the interface import only contracts', async () => {
    const file = 'apps/web/src/x.ts';
    expect(await problems(file, importing('@decoyline/contracts'))).toEqual([]);
    for (const name of ['@decoyline/db', '@decoyline/engine/mask', '@decoyline/runtime']) {
      expect(await problems(file, importing(name)), name).toEqual([
        expect.stringMatching(/only @decoyline\/contracts/),
      ]);
    }
  });

  it('keeps drivers out of the apps, and apps out of everything', async () => {
    expect(await problems('apps/worker/src/x.ts', importing('pg'))).toHaveLength(1);
    expect(await problems('packages/runtime/src/x.ts', importing('pg'))).toHaveLength(1);
    expect(await problems('packages/db/src/x.ts', importing('pg'))).toEqual([]);
    expect(await problems('packages/db/src/x.ts', importing('@decoyline/api'))).toHaveLength(1);
    expect(
      await problems('apps/web/src/x.ts', importing('../../../packages/db/src/index.ts')),
    ).toEqual([expect.stringMatching(/by its name/)]);
  });
});

describe('SQL text (tech spec §3)', () => {
  const file = 'packages/db/src/x.ts';

  it.each([
    'await c.query(`SELECT * FROM ${t}`);',
    "await c.query('SELECT * FROM ' + t);",
    'await c.query({ text: `SELECT * FROM ${t}`, values: [] });',
    'await this.pool.query(`SELECT ${t}`, [1]);',
  ])('refuses %s', async (code) => {
    expect(await problems(file, code)).toEqual([expect.stringMatching(/Never build SQL/)]);
  });

  it.each([
    "await c.query('SELECT $1', [t]);",
    'await c.query(`SELECT 1`);',
    'await c.query(sql`SELECT * FROM ${ident(t)}`);',
  ])('accepts %s', async (code) => {
    expect(await problems(file, code)).toEqual([]);
  });

  it('also covers the pure engine modules', async () => {
    const code = 'await c.query(`SELECT * FROM ${t}`);';
    expect(await problems('packages/engine/src/slice/x.ts', code)).toHaveLength(1);
  });
});
