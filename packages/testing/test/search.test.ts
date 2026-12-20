import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { beforeEach, describe, expect, it } from 'vitest';

import { CANARIES, CompressedFileError, searchFiles, searchText } from '../src/index.ts';

const PLANTED = 'CANARY-text-0110';
const ids = (text: string) => searchText(text, 'here').map(({ canary }) => canary);

describe('the canary list', () => {
  it('holds each value once, and none inside another', () => {
    const forms = CANARIES.flatMap((canary) =>
      canary.forms.map((form) => ({ form, id: canary.id })),
    );
    for (const { form, id } of forms) expect(ids(`(${form})`), form).toContain(id);
    for (const canary of CANARIES.filter(({ kind }) => kind === 'text')) {
      expect(ids(canary.forms.join()), canary.id).toEqual([canary.id]);
    }
  });
});

describe('searchText', () => {
  it('finds a planted canary however it is written', () => {
    const bytes = Buffer.from(PLANTED);
    const spellings = [
      PLANTED,
      `x${PLANTED}x`,
      PLANTED.toLowerCase(),
      JSON.stringify({ a: [{ b: PLANTED }] }),
      `\\x${bytes.toString('hex')}`,
      bytes.toString('hex').toUpperCase(),
      ...['', 'a', 'ab', 'abc'].map((before) =>
        Buffer.from(`${before}${PLANTED} and more`).toString('base64'),
      ),
    ];
    for (const spelling of spellings) expect(ids(spelling), spelling).toEqual([PLANTED]);
  });

  it('reports the place and the name of the canary', () => {
    expect(searchText(`email=${PLANTED}`, 'worker log')).toEqual([
      { canary: PLANTED, place: 'worker log' },
    ]);
  });

  it('finds a number only when it stands alone', () => {
    expect(ids('id 736451982, next')).toEqual(['value of types.scalars.c_integer']);
    expect(ids('id 17364519820')).toEqual([]);
    expect(ids('took 736451982.5 ms')).toEqual(['value of types.scalars.c_integer']);
  });

  it('finds nothing in ordinary text', () => {
    expect(ids('A canary sat on column types.scalars.c_text at 2025-01-01 10:00:00.')).toEqual([]);
    expect(ids('')).toEqual([]);
  });
});

describe('searchFiles', () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'decoyline-search-'));
  });

  it('finds a canary anywhere in a folder, and in a file name', async () => {
    await mkdir(join(folder, 'a/b'), { recursive: true });
    await writeFile(join(folder, 'a/clean.log'), 'nothing here\n');
    await writeFile(join(folder, 'a/b/worker.log'), `{"msg":"${PLANTED}"}\n`);
    await writeFile(join(folder, 'CANARY-name-0113.txt'), '');
    const findings = await searchFiles(folder);
    expect(findings).toEqual([
      { canary: 'CANARY-name-0113', place: expect.stringContaining('name of ') as string },
      { canary: PLANTED, place: join(folder, 'a/b/worker.log') },
    ]);
  });

  it('finds a canary cut in two by the reading buffer', async () => {
    const path = join(folder, 'large.bin');
    // Files are read 64 KiB at a time. Try every way the cut can fall on the value.
    for (let shift = 0; shift <= PLANTED.length; shift += 1) {
      const before = Buffer.alloc(64 * 1024 - shift, 0xff);
      await writeFile(path, Buffer.concat([before, Buffer.from(PLANTED), Buffer.alloc(9)]));
      expect(await searchFiles(path), `shift ${shift}`).toEqual([{ canary: PLANTED, place: path }]);
    }
  });

  it('refuses a compressed file instead of calling it clean', async () => {
    await writeFile(join(folder, 'dump.gz'), gzipSync(PLANTED));
    await expect(searchFiles(folder)).rejects.toThrow(CompressedFileError);
    await writeFile(join(folder, 'dump.gz'), 'PGDMP and then anything');
    await expect(searchFiles(folder)).rejects.toThrow(/pg_dump archive/);
  });
});
