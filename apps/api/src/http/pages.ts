import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};
const PACKED = new Set(['.html', '.js', '.css', '.svg', '.map', '.txt']);

/** The page loads from its own address only, and nobody can frame it (NFR-SAF-06, ADR-027). */
const HEADERS = {
  'content-security-policy': [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
};

interface File {
  body: Buffer;
  packed: Buffer | null;
  type: string;
  etag: string;
  /** Vite puts a hash in the names of these, so they never change. */
  forever: boolean;
}

/**
 * Reads the built interface into memory. Only a name in this list is ever served, so no address
 * can reach another file.
 */
export async function readPages(folder: string): Promise<ReadonlyMap<string, File>> {
  const files = new Map<string, File>();
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const name = `/${relative(folder, path).split(sep).join('/')}`;
    const kind = extname(name);
    const type = TYPES[kind];
    if (type === undefined) continue;
    const body = await readFile(path);
    files.set(name, {
      body,
      packed: PACKED.has(kind) ? gzipSync(body) : null,
      type,
      etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`,
      forever: name.startsWith('/assets/'),
    });
  }
  if (!files.has('/index.html')) throw new Error('WEB_DIR has no index.html: build the interface');
  return files;
}

const OURS = /^\/(v1|healthz|readyz)(\/|$)/;

/** Every GET that is neither the API nor a file gets the page, which reads the address itself. */
export function servePages(
  server: FastifyInstance,
  files: ReadonlyMap<string, File>,
  notFound: (reply: FastifyReply) => Promise<void>,
): void {
  server.get('/*', async (request: FastifyRequest, reply: FastifyReply) => {
    const path = request.url.split('?')[0] ?? '/';
    const isPage = !OURS.test(path) && extname(path) === '';
    const file = files.get(isPage ? '/index.html' : path);
    if (!file || OURS.test(path)) {
      await notFound(reply);
      return;
    }
    void reply.headers({
      ...HEADERS,
      'content-type': file.type,
      'cache-control': file.forever ? 'public, max-age=31536000, immutable' : 'no-cache',
      etag: file.etag,
      vary: 'accept-encoding',
    });
    if (request.headers['if-none-match'] === file.etag) {
      await reply.code(304).send();
      return;
    }
    if (file.packed && /\bgzip\b/.test(request.headers['accept-encoding'] ?? '')) {
      await reply.header('content-encoding', 'gzip').send(file.packed);
      return;
    }
    await reply.send(file.body);
  });
}
