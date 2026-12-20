import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

it('CI runs the same checks in the same order as `pnpm ci:local` (tech spec §7)', () => {
  const { scripts } = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
  const local = scripts['ci:local']?.split(' && ') ?? [];
  const remote = [...read('.github/workflows/ci.yml').matchAll(/- run: (pnpm .+)/g)]
    .map(([, command]) => command)
    .filter((command) => !command?.startsWith('pnpm install'));
  expect(local.length).toBeGreaterThan(5);
  expect(remote).toEqual(local);
});
