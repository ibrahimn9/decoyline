// `pnpm keys:create <file>`: makes the key pair of ADR-011. The private key goes to the file and
// nowhere else; the public key is printed, for the API's settings.
import { writeFileSync } from 'node:fs';

import { createSealKeys } from '../secrets.ts';

const file = process.argv[2];
if (file === undefined) {
  process.stderr.write('usage: pnpm keys:create <file for the private key>\n');
  process.exit(2);
}
const { publicKey, privateKey } = await createSealKeys();
try {
  // `wx` refuses an existing file: replacing a key makes every stored secret useless.
  const text = `${Buffer.from(privateKey).toString('base64')}\n`;
  writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
  process.stdout.write(`SEAL_PUBLIC_KEY=${Buffer.from(publicKey).toString('base64')}\n`);
} catch (error) {
  const exists = (error as { code?: unknown }).code === 'EEXIST';
  process.stderr.write(exists ? `${file} exists already\n` : `${file} can't be written\n`);
  process.exitCode = 1;
}
