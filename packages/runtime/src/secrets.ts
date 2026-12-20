// Opens sealed secrets. Only the worker imports this file; lint refuses it to the API (ADR-011).

import { readFileSync } from 'node:fs';

import sodium from 'libsodium-wrappers';

import { addressText, seal } from './seal.ts';
import type { SealedAddress, SealedRowsPlace } from './seal.ts';

export interface SealKeys {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

const KEY_BYTES = 32;
const MASK_KEY_BYTES = 32;

/** A secret that can't be opened, or that isn't for this source. Never says what was inside. */
export class SecretError extends Error {
  override readonly name = 'SecretError';
}

export async function createSealKeys(): Promise<SealKeys> {
  await sodium.ready;
  const { publicKey, privateKey } = sodium.crypto_box_keypair();
  return { publicKey, privateKey };
}

/** The private key file holds 32 bytes in base64, as `pnpm keys:create` writes it. */
export async function readSealKeys(file: string): Promise<SealKeys> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8').trim();
  } catch {
    throw new SecretError('the private key file can’t be read');
  }
  const privateKey = Buffer.from(text, 'base64');
  if (privateKey.length !== KEY_BYTES || privateKey.toString('base64') !== text) {
    throw new SecretError('the private key file doesn’t hold a key made by `pnpm keys:create`');
  }
  await sodium.ready;
  return { privateKey, publicKey: sodium.crypto_scalarmult_base(privateKey) };
}

async function open(keys: SealKeys, sealed: Uint8Array): Promise<Record<string, unknown>> {
  await sodium.ready;
  try {
    const opened = sodium.crypto_box_seal_open(sealed, keys.publicKey, keys.privateKey);
    return JSON.parse(Buffer.from(opened).toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new SecretError('a secret can’t be opened with this private key');
  }
}

/** Refuses when the address isn't the one the password was typed for (ADR-018). */
export async function openPassword(
  keys: SealKeys,
  sealed: Uint8Array,
  address: SealedAddress,
): Promise<string> {
  const content = await open(keys, sealed);
  if (content.is !== 'source password' || typeof content.password !== 'string') {
    throw new SecretError('this isn’t the password of a source');
  }
  if (content.address !== addressText(address)) {
    throw new SecretError('the address changed after the password was typed: type it again');
  }
  return content.password;
}

export async function openRowKeys(
  keys: SealKeys,
  sealed: Uint8Array,
  { sourceId, tableId }: SealedRowsPlace,
): Promise<string[][]> {
  const content = await open(keys, sealed);
  const rows: unknown = content.keys;
  const isRows =
    Array.isArray(rows) &&
    rows.every((row) => Array.isArray(row) && row.every((part) => typeof part === 'string'));
  if (
    content.is !== 'rows to always include' ||
    content.source !== sourceId ||
    content.table !== tableId ||
    !isRows
  ) {
    throw new SecretError('these aren’t rows of this source’s root table');
  }
  return rows;
}

/** A source's master key, random and made here, in the worker (LLD 4 §1). */
export async function createMaskKey(
  keys: SealKeys,
  sourceId: string,
): Promise<{ key: Buffer; sealed: Buffer }> {
  await sodium.ready;
  const key = Buffer.from(sodium.randombytes_buf(MASK_KEY_BYTES));
  const content = { is: 'mask key', source: sourceId, key: key.toString('base64') };
  return { key, sealed: await seal(keys.publicKey, content) };
}

export async function openMaskKey(
  keys: SealKeys,
  sealed: Uint8Array,
  sourceId: string,
): Promise<Buffer> {
  const content = await open(keys, sealed);
  const key = Buffer.from(typeof content.key === 'string' ? content.key : '', 'base64');
  if (content.is !== 'mask key' || content.source !== sourceId || key.length !== MASK_KEY_BYTES) {
    throw new SecretError('this isn’t the masking key of this source');
  }
  return key;
}
