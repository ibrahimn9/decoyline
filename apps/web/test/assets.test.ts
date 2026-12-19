import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const copy = new URL('../assets/', import.meta.url);
const design = new URL('../../../system-design/05-ui-ux/assets/', import.meta.url);
const SHIPPED = ['tokens.css', 'fonts/', 'logo/', 'licenses/'];

/** Every file below `dir`, as paths relative to it. */
function files(dir: URL, prefix = ''): string[] {
  return readdirSync(new URL(prefix, dir)).flatMap((name) => {
    const path = `${prefix}${name}`;
    return statSync(new URL(path, dir)).isDirectory() ? files(dir, `${path}/`) : [path];
  });
}

// system-design/ isn't published, so in the public repository the copy is the only one.
describe.runIf(existsSync(design))('interface assets (CLAUDE.md §7)', () => {
  it('are exactly the tokens, fonts, logos and licences of the design', () => {
    const wanted = files(design).filter((path) => SHIPPED.some((start) => path.startsWith(start)));
    expect(files(copy).sort()).toEqual(wanted.sort());
    for (const path of wanted) {
      expect(readFileSync(new URL(path, copy)), path).toEqual(readFileSync(new URL(path, design)));
    }
  });
});
