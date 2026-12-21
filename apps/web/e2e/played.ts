// Answers of an API that isn't there, for what is slow or hard to cause: a failed check, a week of
// copies, several databases. Every answer has to satisfy its contract, so none can go stale.

import {
  LIMITS,
  checkReportSchema,
  columnSchema,
  copySchema,
  PROBLEMS,
  pageSchema,
  problemSchema,
  problemsSchema,
  refreshDetailSchema,
  refreshSchema,
  sessionSchema,
  settingsSchema,
  sourceSchema,
  tableSchema,
} from '@decoyline/contracts';
import type {
  CheckReport,
  Copy,
  ProblemCode,
  RefreshDetail,
  Session,
  Source,
} from '@decoyline/contracts';
import type { Page } from '@playwright/test';

const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** An id that says what it is when a test fails. */
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
export const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

export const SHOP = id(1);
const CRM = id(2);
const ME = id(10);

interface Play {
  session: Session | null;
  source: Source;
  refreshes: RefreshDetail[];
  copies: Copy[];
  checks: Record<string, CheckReport>;
  /** A path that answers an error, such as `/copies`. */
  broken?: { path: string; code: ProblemCode };
}

const DONE = {
  source_id: SHOP,
  step: null,
  rules_version: 14,
  size_bytes: 1_200_000_000,
  waiting_columns: 0,
  started_by: null,
  token_id: null,
  starter_name: null,
  error: null,
  cancel_requested: false,
  withdrawn_reason: null,
  check_passed: true,
  rows: 120_962,
  tables: [],
} as const;

export const refresh = (n: number, at: number, change: Partial<RefreshDetail> = {}) =>
  ({
    ...DONE,
    ...{ id: id(100 + n), state: 'released' as const, created_at: ago(at), data_as_of: ago(at) },
    ...{ finished_at: ago(at - 6 * 60_000), tables: [], ...change },
  }) satisfies RefreshDetail;

export const copy = (n: number, owner: string, days: number, change: Partial<Copy> = {}): Copy => ({
  id: id(200 + n),
  source_id: SHOP,
  name: `${owner.toLowerCase()}_copy`,
  state: 'ready',
  shared: false,
  owner_id: owner === 'Ada' ? ME : id(300 + n),
  token_id: null,
  owner_name: owner,
  refresh_id: id(101),
  data_as_of: ago(days * DAY),
  size_bytes: 1_200_000_000,
  rows: 120_962,
  expires_at: ago((days - 7) * DAY),
  created_at: ago(days * DAY),
  why: null,
  reset_requested: false,
  connection: { host: 'copies.example.com', port: 5432, database: `dl_c_${n}`, user: `dl_u_${n}` },
  ...change,
});

export const check = (refreshId: string, change: Partial<CheckReport> = {}): CheckReport => ({
  refresh_id: refreshId,
  passed: true,
  checked_at: ago(HOUR),
  findings: [],
  columns: { masked: 31, kept: 46, left_out: 3, computed: 0 },
  rows: 120_962,
  values: 1_204_118,
  originals: { fingerprints: 812_406, searched: 812_406, short: 0, common: 0 },
  allowed: [],
  notes: [],
  json_losses: [],
  emptied_links: [],
  left_out: [],
  limits:
    'This check looks for original values and familiar patterns. It can’t recognise personal data that nobody marked and that has no familiar shape. Treat copies as private.',
  ...change,
});

export const session = (role: 'admin' | 'reviewer' | 'developer', sources = 1): Session => ({
  person: { id: ME, email: 'ada@example.com', name: 'Ada Example', is_admin: role === 'admin' },
  sources: [
    { id: SHOP, name: 'shop_production', role },
    { id: CRM, name: 'crm_production', role },
  ].slice(0, sources),
});

export const shop = (change: Partial<Source> = {}): Source => ({
  id: SHOP,
  name: 'shop_production',
  state: 'ready',
  server_version: 18,
  checked_at: ago(HOUR),
  read_error: null,
  waiting: 0,
  latest_refresh: null,
  schedule: '0 4 * * *',
  role: 'admin',
  created_at: ago(90 * DAY),
  address: {
    ...{ host: 'db.example.com', port: 5432, database: 'shop', username: 'decoyline_reader' },
    ...{ tls_mode: 'verify-full' as const, has_tls_authority: false },
  },
  settings: {},
  ...change,
});

const page = (items: unknown[]) => ({ items, next: null });
/** As in the list, which leaves out the progress of each table. */
const listed = (one: RefreshDetail) => refreshSchema.strip().parse(one);

/** What was asked and has no answer here: a test that ends with one of these proves nothing. */
export const unforeseen: string[] = [];

/** Every call of the interface is answered from here. */
export async function play(browser: Page, given: Partial<Play>): Promise<void> {
  const {
    session: who,
    source,
    refreshes,
    copies,
    checks,
    broken,
  }: Play = {
    ...{ session: session('admin'), source: shop(), refreshes: [], copies: [], checks: {} },
    ...given,
  };
  const about = `/v1/sources/${SHOP}`;
  const answers: Record<string, () => unknown> = {
    '/v1/settings': () =>
      settingsSchema.parse({
        limits: Object.fromEntries(
          Object.entries(LIMITS).map(([name, { usual: value, most }]) => [
            name,
            { value, built_in: value, most, chosen: false },
          ]),
        ),
      }),
    '/v1/session': () => who && sessionSchema.parse(who),
    [about]: () => sourceSchema.parse(source),
    [`${about}/refreshes`]: () => pageSchema(refreshSchema).parse(page(refreshes.map(listed))),
    [`${about}/copies`]: () => pageSchema(copySchema).parse(page(copies)),
    [`${about}/tables`]: () => pageSchema(tableSchema).parse(page([])),
    [`${about}/columns`]: () => pageSchema(columnSchema).parse(page([])),
    [`${about}/objects`]: () => page([]),
    [`${about}/slice`]: () => null,
    [`${about}/tokens`]: () => ({ items: [] }),
    [`${about}/problems`]: () =>
      problemsSchema.parse({ read_error: null, not_copied: [], tables: [], columns: [] }),
    ...Object.fromEntries(
      refreshes.map((one) => [`/v1/refreshes/${one.id}`, () => refreshDetailSchema.parse(one)]),
    ),
    ...Object.fromEntries(
      Object.entries(checks).map(([of, report]) => [
        `/v1/refreshes/${of}/check`,
        () => checkReportSchema.parse(report),
      ]),
    ),
  };
  const refuse = (code: ProblemCode) => {
    const [status, title] = PROBLEMS[code];
    const problem = { type: 'about:blank', title, status, code, detail: `${title}.` };
    return {
      status,
      json: problemSchema.parse({ ...problem, subjects: [], request_id: 'played' }),
    };
  };
  await browser.route('**/v1/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    const answer = answers[pathname]?.();
    if (broken && pathname.endsWith(broken.path)) await route.fulfill(refuse(broken.code));
    else if (pathname === '/v1/session' && !who) await route.fulfill(refuse('not_signed_in'));
    else if (answer === undefined) {
      if (!pathname.includes(CRM)) unforeseen.push(pathname);
      await route.fulfill(refuse('not_found'));
    } else await route.fulfill({ json: answer });
  });
}
