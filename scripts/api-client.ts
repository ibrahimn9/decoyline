// A person who uses the real API, for `pnpm leak:check` and the load report. Keeps every answer,
// so that all of them can be searched.

import type { Scope } from '../apps/api/src/http/endpoint.ts';
import { ENDPOINTS } from '../apps/api/src/endpoints/index.ts';

type Method = 'GET' | 'POST' | 'PUT';

export class ApiClient {
  readonly #url: string;
  #cookie = '';
  /** Everything it answered, errors too. */
  readonly answers: string[] = [];

  private constructor(url: string) {
    this.#url = url;
  }

  /** Becomes the first admin with the link from the log (ADR-026). */
  static async asFirstAdmin(url: string, log: string): Promise<ApiClient> {
    const token = /\/welcome\?first=1#([\w-]+)/.exec(log)?.[1];
    if (token === undefined) throw new Error('the log of the api has no link for the first admin');
    const client = new ApiClient(url);
    const body = { email: 'ada@example.com', name: 'Ada Example', password: 'invented-password-1' };
    await client.send('POST', `/v1/invitations/${token}`, body);
    if (client.#cookie === '') throw new Error('the first admin is not signed in');
    return client;
  }

  async send<T>(method: Method, path: string, body?: unknown): Promise<T> {
    const { status, text } = await this.#ask(method, path, body);
    if (status >= 400) throw new Error(`${method} ${path} answered ${status}: ${text}`);
    return JSON.parse(text) as T;
  }

  async #ask(method: Method, path: string, body?: unknown) {
    const response = await fetch(`${this.#url}${path}`, {
      method,
      headers: {
        cookie: this.#cookie,
        'x-decoyline-request': '1',
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    this.answers.push(text);
    this.#cookie = response.headers.get('set-cookie')?.split(';')[0] ?? this.#cookie;
    return { status: response.status, text };
  }

  /**
   * Calls every endpoint that reads, for everything there is, to the last page. The list is the
   * endpoint table itself, so a new endpoint is searched without a change here.
   */
  async readEverything(ids: Partial<Record<Scope, readonly string[]>>): Promise<number> {
    let calls = 0;
    for (const { method, path, scope, access } of ENDPOINTS) {
      if (method !== 'GET' || access === 'public') continue;
      const things = scope === null ? [''] : (ids[scope] ?? []);
      if (things.length === 0) throw new Error(`GET ${path}: there is nothing to read`);
      let answered = 0;
      for (const id of things) {
        let after: string | null = null;
        do {
          const query: string = after === null ? '' : `?after=${after}`;
          const { status, text } = await this.#ask('GET', `${path.replace(':id', id)}${query}`);
          calls += 1;
          // A refresh that failed before its check has no report.
          if (status === 404 && path.endsWith('/check')) break;
          if (status !== 200) throw new Error(`GET ${path} answered ${status}: ${text}`);
          answered += 1;
          after = (JSON.parse(text) as { next?: string | null }).next ?? null;
        } while (after !== null);
      }
      if (answered === 0) throw new Error(`GET ${path} never answered`);
    }
    return calls;
  }
}
