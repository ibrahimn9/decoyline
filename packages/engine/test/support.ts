import type { SourceAddress } from '../src/structure/index.ts';

/** The parts of a test server's address. Test containers don't encrypt unless a test sets it up. */
export function addressOf(url: string): SourceAddress {
  const { hostname, port, pathname, username, password } = new URL(url);
  return {
    host: hostname,
    port: Number(port),
    database: decodeURIComponent(pathname.slice(1)),
    user: decodeURIComponent(username),
    password: decodeURIComponent(password),
    tls: 'disable',
  };
}
