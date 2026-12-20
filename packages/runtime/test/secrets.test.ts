import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { sealPassword } from '../src/index.ts';
import type { SealedAddress } from '../src/index.ts';
import {
  createMaskKey,
  createSealKeys,
  openMaskKey,
  openPassword,
  readSealKeys,
} from '../src/secrets.ts';

const address: SealedAddress = {
  host: 'db.example.com',
  port: 5432,
  database: 'shop',
  username: 'reader',
  tlsMode: 'verify-full',
  tlsAuthority: null,
};
const PASSWORD = 'pass"wörd';

describe('sealed secrets (ADR-011)', () => {
  it('opens a password only with the private key, and hides it when sealed', async () => {
    const keys = await createSealKeys();
    const sealed = await sealPassword(keys.publicKey, PASSWORD, address);
    expect(sealed.includes('wörd')).toBe(false);
    expect(sealed.equals(await sealPassword(keys.publicKey, PASSWORD, address))).toBe(false);
    expect(await openPassword(keys, sealed, address)).toBe(PASSWORD);
    await expect(openPassword(await createSealKeys(), sealed, address)).rejects.toThrow(
      'can’t be opened with this private key',
    );
    sealed[60] = (sealed[60] ?? 0) ^ 1;
    await expect(openPassword(keys, sealed, address)).rejects.toThrow('can’t be opened');
  });

  it('refuses to use a password for another address (ADR-018)', async () => {
    const keys = await createSealKeys();
    const sealed = await sealPassword(keys.publicKey, PASSWORD, address);
    const changes: Partial<SealedAddress>[] = [
      { host: 'attacker.example.com' },
      { port: 5433 },
      { database: 'other' },
      { username: 'other' },
      { tlsMode: 'disable' },
      { tlsAuthority: 'another certificate' },
    ];
    for (const change of changes) {
      await expect(openPassword(keys, sealed, { ...address, ...change })).rejects.toThrow(
        'the address changed',
      );
    }
  });

  it('makes a masking key that opens for its own source only', async () => {
    const keys = await createSealKeys();
    const { key, sealed } = await createMaskKey(keys, 'source-1');
    expect(key).toHaveLength(32);
    expect(await openMaskKey(keys, sealed, 'source-1')).toEqual(key);
    await expect(openMaskKey(keys, sealed, 'source-2')).rejects.toThrow('of this source');
    await expect(openPassword(keys, sealed, address)).rejects.toThrow('isn’t the password');
    const password = await sealPassword(keys.publicKey, PASSWORD, address);
    await expect(openMaskKey(keys, password, 'source-1')).rejects.toThrow('of this source');
  });
});

describe('pnpm keys:create', () => {
  const script = new URL('../src/cli/create-keys.ts', import.meta.url).pathname;
  const folder = mkdtempSync(join(tmpdir(), 'decoyline-keys-'));

  it('writes a private key the worker can use, for its owner only', async () => {
    const file = join(folder, 'seal.key');
    const printed = execFileSync(process.execPath, [script, file], { encoding: 'utf8' });
    const keys = await readSealKeys(file);
    expect(printed).toBe(`SEAL_PUBLIC_KEY=${Buffer.from(keys.publicKey).toString('base64')}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const before = readFileSync(file, 'utf8');
    expect(spawnSync(process.execPath, [script, file]).status).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('refuses a file that holds something else, without showing it', async () => {
    const file = join(folder, 'wrong.key');
    writeFileSync(file, 'not a key');
    await expect(readSealKeys(file)).rejects.toThrow(/^the private key file doesn’t hold a key/);
    await expect(readSealKeys(join(folder, 'missing'))).rejects.toThrow('can’t be read');
  });
});
