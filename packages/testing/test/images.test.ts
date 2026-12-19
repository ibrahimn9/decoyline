import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

import { DEFAULT_MAJOR, IMAGES, testedMajors } from '../src/index.ts';

it('tests run on the same PostgreSQL as the dev stack', () => {
  const compose = readFileSync(
    new URL('../../../infra/compose/docker-compose.yml', import.meta.url),
    'utf8',
  );
  const images = [...compose.matchAll(/^\s+image: (\S+)$/gm)].map(([, image]) => image);
  expect(images).toEqual([IMAGES[DEFAULT_MAJOR]]);
});

it('reads the list of versions to test', () => {
  expect(testedMajors('')).toEqual([18]);
  expect(testedMajors('15,19')).toEqual([15, 19]);
  expect(() => testedMajors('14')).toThrow(/14 is not supported/);
});
