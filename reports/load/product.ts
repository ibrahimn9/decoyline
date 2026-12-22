// Uses the real product as a team does: adds the source, decides about its columns, makes copies.

import { setTimeout as sleep } from 'node:timers/promises';

import type {
  Column,
  Copy,
  PlanAnswer,
  RefreshDetail,
  Slice,
  Source,
  Table,
} from '../../packages/contracts/src/index.ts';
import { ApiClient } from '../../scripts/api-client.ts';

/** What a careful person decides about the shop. Everything else is kept. */
const MASKS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'shop.customers': {
    id: 'identifier',
    referred_by: 'identifier',
    email: 'email',
    full_name: 'name',
    phone: 'phone',
    born: 'date_of_birth',
    company: 'company',
    preferences: 'json',
    notes: 'free_text',
  },
  'shop.addresses': {
    customer_id: 'identifier',
    recipient: 'name',
    street: 'address',
    city: 'address',
    postcode: 'address',
  },
  'shop.orders': { customer_id: 'identifier', gift_note: 'free_text' },
  'billing.payments': { id: 'identifier', payer: 'name', iban: 'iban' },
  'support.messages': { customer_id: 'identifier', sender: 'name', body: 'free_text' },
  'shop.sessions': { id: 'identifier', customer_id: 'identifier', ip: 'ip' },
  'shop.page_views': { customer_id: 'identifier' },
};

interface Page<T> {
  items: T[];
  next: string | null;
}

export class LoadedProduct {
  readonly #client: ApiClient;
  readonly #sourceId: string;

  private constructor(client: ApiClient, sourceId: string) {
    this.#client = client;
    this.#sourceId = sourceId;
  }

  /** Signs in, adds the source and decides about every column. */
  static async open(url: string, log: string, readerUrl: string): Promise<LoadedProduct> {
    const client = await ApiClient.asFirstAdmin(url, log);
    const reader = new URL(readerUrl);
    const { id } = await client.send<Source>('POST', '/v1/sources', {
      name: 'shop',
      host: reader.hostname,
      port: Number(reader.port),
      database: reader.pathname.slice(1),
      username: reader.username,
      password: reader.password,
      tls_mode: 'disable',
    });
    const product = new LoadedProduct(client, id);
    await until('the reading of the source', 300, async () => {
      const source = await client.send<Source>('GET', `/v1/sources/${id}`);
      if (source.read_error) throw new Error(`the source was not read: ${source.read_error.code}`);
      return source.checked_at === null ? undefined : true;
    });
    await product.#decide();
    return product;
  }

  async #all<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    for (let after: string | null = ''; after !== null;) {
      const query: string = after === '' ? '' : `?after=${after}`;
      const page: Page<T> = await this.#client.send('GET', `${path}${query}`);
      items.push(...page.items);
      after = page.next;
    }
    return items;
  }

  async #decide(): Promise<void> {
    const columns = await this.#all<Column>(`/v1/sources/${this.#sourceId}/columns`);
    const rules = columns.map((column) => {
      const kind = MASKS[column.table]?.[column.name];
      const common = { column_id: column.id, for_type: column.type };
      if (kind === undefined) return { ...common, state: 'kept', reason: 'no person in it' };
      const proposed = column.proposed_mask;
      const options = proposed?.kind === kind ? proposed.options : {};
      return { ...common, state: 'masked', mask_kind: kind, options };
    });
    await this.#client.send('POST', `/v1/sources/${this.#sourceId}/column-rules`, { rules });
  }

  async chooseSlice(share: number): Promise<void> {
    const tables = await this.#all<Table>(`/v1/sources/${this.#sourceId}/tables`);
    const root = tables.find(({ name }) => name === 'customers');
    if (!root) throw new Error('the shop has no customers');
    await this.#client.send<Slice>('PUT', `/v1/sources/${this.#sourceId}/slice`, {
      root_table_id: root.id,
      share,
    });
  }

  async plan(): Promise<PlanAnswer> {
    const { id } = await this.#client.send<PlanAnswer>(
      'POST',
      `/v1/sources/${this.#sourceId}/plans`,
    );
    return until('the plan', 3600, async () => {
      const plan = await this.#client.send<PlanAnswer>('GET', `/v1/plans/${id}`);
      if (plan.error !== null) throw new Error(`the plan failed: ${plan.error}`);
      const problem = plan.result?.problems[0];
      if (problem) throw new Error(`the plan has a problem: ${problem.message}`);
      return plan.state === 'done' ? plan : undefined;
    });
  }

  async refresh(): Promise<RefreshDetail> {
    const path = `/v1/sources/${this.#sourceId}/refreshes`;
    const { id } = await this.#client.send<RefreshDetail>('POST', path);
    return until('the refresh', 4 * 3600, async () => {
      const refresh = await this.#client.send<RefreshDetail>('GET', `/v1/refreshes/${id}`);
      if (refresh.state === 'released') return refresh;
      if (refresh.finished_at === null) return undefined;
      const report = await this.#client
        .send('GET', `/v1/refreshes/${id}/check`)
        .catch(() => undefined);
      throw new Error(
        `the refresh ended as ${refresh.state}: ${refresh.error?.message ?? ''} ${JSON.stringify(report)}`,
      );
    });
  }

  async check(refreshId: string): Promise<unknown> {
    return this.#client.send('GET', `/v1/refreshes/${refreshId}/check`);
  }

  /** Answers how many seconds a developer waits. */
  async copy(name: string): Promise<number> {
    const start = performance.now();
    const path = `/v1/sources/${this.#sourceId}/copies`;
    const { id } = await this.#client.send<Copy>('POST', path, { name });
    await until('the copy', 600, async () => {
      const { state, why } = await this.#client.send<Copy>('GET', `/v1/copies/${id}`);
      if (state === 'failed') throw new Error(`no copy was made: ${why ?? ''}`);
      return state === 'ready' ? true : undefined;
    });
    return (performance.now() - start) / 1000;
  }
}

async function until<T>(
  what: string,
  seconds: number,
  look: () => Promise<T | undefined>,
): Promise<T> {
  for (const end = performance.now() + seconds * 1000; performance.now() < end;) {
    const found = await look();
    if (found !== undefined) return found;
    await sleep(200);
  }
  throw new Error(`waited ${seconds} seconds for ${what}`);
}
