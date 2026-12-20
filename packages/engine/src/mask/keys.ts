import { createHmac, hkdfSync } from 'node:crypto';

/** What a key is for (LLD 4 §1). */
export type KeyLabel = 'definition' | 'pick' | `fake:${string}` | `key:${string}`;

/** One key for each use, so that one never weakens another. */
export const deriveKey = (master: Buffer, label: KeyLabel): Buffer =>
  Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), `decoyline:${label}`, 32));

/** 32 bytes that look random and depend only on the key, the text and the attempt. */
export type Digest = (text: string, attempt: number) => Buffer;

export function digestWith(key: Buffer): Digest {
  return (text, attempt) => createHmac('sha256', key).update(`${attempt}:${text}`).digest();
}
