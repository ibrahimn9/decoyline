import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { ENDPOINTS } from '../src/endpoints/index.ts';
import { openApiDocument } from '../src/openapi.ts';

type Json = Record<string, unknown>;
interface Document {
  paths: Record<string, Record<string, Json>>;
  components: { schemas: Record<string, Json>; responses: Json };
}

const document = openApiDocument(ENDPOINTS) as unknown as Document;
const text = JSON.stringify(document);

describe('the OpenAPI file (LLD 6 §5)', () => {
  it('is up to date: if not, run `pnpm openapi:write`', () => {
    const file = new URL('../../../packages/contracts/openapi.json', import.meta.url);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(JSON.parse(text));
  });

  it('has every endpoint', () => {
    const operations = Object.entries(document.paths).flatMap(([path, methods]) =>
      Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`),
    );
    expect(operations.sort()).toEqual(
      ENDPOINTS.map(({ method, path }) => `${method} ${path.replaceAll(/:(\w+)/g, '{$1}')}`).sort(),
    );
  });

  it('has every parameter that a path names', () => {
    for (const [path, methods] of Object.entries(document.paths)) {
      const inPath = [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
      for (const operation of Object.values(methods)) {
        const parameters = (operation.parameters ?? []) as { name: string; in: string }[];
        const listed = parameters.filter((one) => one.in === 'path').map(({ name }) => name);
        expect({ path, names: listed.sort() }).toEqual({ path, names: inPath });
      }
    }
  });

  it('defines each schema it refers to, and none only as itself', () => {
    const used = new Set([...text.matchAll(/#\/components\/schemas\/(\w+)/g)].map(([, id]) => id));
    expect(used.size).toBeGreaterThan(20);
    for (const name of used) {
      const schema = document.components.schemas[name ?? ''];
      expect({ name, isDefined: schema !== undefined }).toEqual({ name, isDefined: true });
      expect(schema).not.toHaveProperty('$ref');
    }
    expect(text).not.toContain('$defs');
  });

  it('says who may call, as the table does', () => {
    const of = (path: string, method: string) => document.paths[path]?.[method];
    expect(of('/healthz', 'get')?.security).toEqual([]);
    expect(of('/v1/people', 'get')?.security).toEqual([{ session: [] }]);
    expect(of('/v1/sources/{id}/copies', 'post')?.security).toEqual([
      { session: [] },
      { token: [] },
    ]);
  });
});
