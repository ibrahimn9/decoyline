// The real thing for the browser tests (ADR-027): `node e2e/stack.ts [port]`, until it is stopped.
// It writes what the tests need to know to .stack/state.json, and the logs beside it.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { startDecoyline } from '@decoyline/testing';

const folder = fileURLToPath(new URL('../.stack/', import.meta.url));
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder);

const port = Number(process.argv[2] ?? 5184);
const running = await startDecoyline(port, fileURLToPath(new URL('../dist/', import.meta.url)));
const reader = new URL(running.source.readerUrl);
writeFileSync(
  `${folder}state.json`,
  JSON.stringify({
    url: running.url,
    welcomeLink: running.welcomeLink,
    source: {
      host: reader.hostname,
      port: reader.port,
      database: reader.pathname.slice(1),
      username: reader.username,
      password: reader.password,
    },
    sourceAdminUrl: running.source.adminUrl,
  }),
);
process.stdout.write(`${running.url} is ready\n`);

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  writeFileSync(`${folder}log.txt`, running.log());
  void running.stop().then(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
// Without this the process would end: nothing else keeps it open.
setInterval(() => undefined, 60_000);
