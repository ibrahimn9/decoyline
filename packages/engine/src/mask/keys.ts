import { hkdfSync } from 'node:crypto';

/** What a key is for (LLD 4 §1). Others come with masking. */
export type KeyLabel = 'definition' | 'pick';

/** One key for each use, so that one never weakens another. */
export const deriveKey = (master: Buffer, label: KeyLabel): Buffer =>
  Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), `decoyline:${label}`, 32));
