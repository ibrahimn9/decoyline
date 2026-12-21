// `pnpm openapi:write`: writes every endpoint of the API to packages/contracts/openapi.json.
// apps/api/test/openapi.test.ts fails when the file is out of date (LLD 6 §5).

import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { format, resolveConfig } from 'prettier';

import { ENDPOINTS } from '../apps/api/src/endpoints/index.ts';
import { openApiDocument } from '../apps/api/src/openapi.ts';

const file = fileURLToPath(new URL('../packages/contracts/openapi.json', import.meta.url));
const text = JSON.stringify(openApiDocument(ENDPOINTS));
await writeFile(file, await format(text, { ...(await resolveConfig(file)), filepath: file }));
process.stdout.write('wrote packages/contracts/openapi.json\n');
