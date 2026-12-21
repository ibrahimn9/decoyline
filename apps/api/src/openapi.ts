import * as contracts from '@decoyline/contracts';
import { z } from 'zod';

import type { Access, Endpoint } from './http/endpoint.ts';
import { REQUEST_HEADER, SESSION_COOKIE } from './http/register.ts';

type Json = Record<string, unknown>;

/** `Object` would hide the one of the language in a generated client. */
const RENAMED: Record<string, string> = { Object: 'DatabaseObject' };
/** `copySchema` is `Copy` in the file. */
const named = z.registry<{ id: string }>();
for (const [name, value] of Object.entries(contracts)) {
  if (!(value instanceof z.ZodType) || !name.endsWith('Schema')) continue;
  const id = `${name.charAt(0).toUpperCase()}${name.slice(1, -'Schema'.length)}`;
  named.add(value, { id: RENAMED[id] ?? id });
}
const unnamed = z.registry<{ id: string }>();

type Schemas = Record<string, Json>;

/**
 * What a request may hold is written in full. An answer names the schemas it is made of, and
 * they are added to `shared`.
 */
function schemaOf(schema: z.ZodType, io: 'input' | 'output', shared: Schemas = {}): Json {
  const json = z.toJSONSchema(schema, {
    io,
    metadata: io === 'output' ? named : unnamed,
    // The format says it already.
    override: ({ jsonSchema }) => {
      if (jsonSchema.format === 'uuid' || jsonSchema.format === 'date-time') {
        delete jsonSchema.pattern;
      }
    },
  });
  const text = JSON.stringify(json).replaceAll('"#/$defs/', '"#/components/schemas/');
  // OpenAPI 3.1 says once, for all, which dialect this is.
  const whole = JSON.parse(text) as Json & { $defs?: Schemas };
  const own = without(whole, ['$schema', '$defs']);
  for (const [name, inner] of Object.entries(whole.$defs ?? {})) shared[name] = withoutId(inner);
  const id = named.get(schema)?.id;
  if (io === 'input' || id === undefined) return withoutId(own);
  // A schema with a name of its own may come back as a mere reference to it.
  if (own.$ref === undefined) shared[id] = withoutId(own);
  return { $ref: `#/components/schemas/${id}` };
}

const without = (json: Json, names: readonly string[]): Json =>
  Object.fromEntries(Object.entries(json).filter(([name]) => !names.includes(name)));

/** The id of a schema is its name in the file, not a part of it. */
const withoutId = (json: Json): Json => without(json, ['id', '$id']);

/** One parameter for each field of an object schema. */
function parametersOf(schema: z.ZodType | undefined, place: 'path' | 'query'): Json[] {
  if (!schema) return [];
  const { properties = {}, required = [] } = schemaOf(schema, 'input') as {
    properties?: Record<string, Json>;
    required?: string[];
  };
  return Object.entries(properties).map(([name, inner]) => ({
    name,
    in: place,
    required: place === 'path' || required.includes(name),
    schema: inner,
  }));
}

const WHO: Record<Access, string> = {
  public: 'Anybody may call this.',
  person: 'For anybody who is signed in.',
  developer: 'Needs the developer role.',
  reviewer: 'Needs the reviewer role.',
  admin: 'For admins.',
};

const whoMay = ({ access, token }: Endpoint): string =>
  `${WHO[access]}${access === 'public' ? '' : token ? ' A token may call it.' : ' A token may not call it.'}`;

const securityOf = ({ access, token }: Endpoint): Json[] =>
  access === 'public' ? [] : [{ session: [] }, ...(token ? [{ token: [] }] : [])];

const IDEMPOTENCY_KEY = {
  name: 'Idempotency-Key',
  in: 'header',
  required: false,
  description: 'Send the same key again to repeat a request safely. Kept for 24 hours.',
  schema: { type: 'string', minLength: 1, maxLength: 200, pattern: '^[\\x21-\\x7e]+$' },
};

function operationOf(one: Endpoint, shared: Schemas): Json {
  const { params, query, body, answer } = one.schemas;
  const parameters = [
    ...parametersOf(params, 'path'),
    ...parametersOf(query, 'query'),
    ...(one.method === 'POST' && one.access !== 'public' ? [IDEMPOTENCY_KEY] : []),
  ];
  const json = (schema: Json) => ({ 'application/json': { schema } });
  return {
    summary: one.summary,
    description: whoMay(one),
    security: securityOf(one),
    ...(parameters.length > 0 && { parameters }),
    ...(body && { requestBody: { required: true, content: json(schemaOf(body, 'input')) } }),
    responses: {
      [one.status]:
        one.status === 204
          ? { description: 'Done' }
          : { description: 'Done', content: json(schemaOf(answer, 'output', shared)) },
      default: { $ref: '#/components/responses/Problem' },
    },
  };
}

/** The endpoint table as OpenAPI 3.1, from the schemas that check the requests (LLD 6 §5). */
export function openApiDocument(endpoints: readonly Endpoint[]): Json {
  const paths: Record<string, Json> = {};
  const shared: Schemas = {};
  for (const one of endpoints) {
    const path = one.path.replaceAll(/:(\w+)/g, '{$1}');
    paths[path] = { ...paths[path], [one.method.toLowerCase()]: operationOf(one, shared) };
  }
  const problem = schemaOf(contracts.problemSchema, 'output', shared);
  return {
    openapi: '3.1.0',
    info: {
      title: 'Decoyline',
      version: 'v1',
      description: 'Safe, realistic copies of a production PostgreSQL database.',
      license: { name: 'MIT', identifier: 'MIT' },
    },
    paths,
    components: {
      schemas: Object.fromEntries(Object.entries(shared).sort(([a], [b]) => (a < b ? -1 : 1))),
      securitySchemes: {
        session: {
          type: 'apiKey',
          in: 'cookie',
          name: SESSION_COOKIE,
          description: `For people. Every change also needs the header ${REQUEST_HEADER}: 1.`,
        },
        token: { type: 'http', scheme: 'bearer', description: 'For CI: a token of one source.' },
      },
      responses: {
        Problem: {
          description: 'What went wrong (RFC 9457). It never holds a value from a source.',
          content: { 'application/problem+json': { schema: problem } },
        },
      },
    },
  };
}
