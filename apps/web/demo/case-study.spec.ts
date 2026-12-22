import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';
import type { Browser, Locator, Page } from '@playwright/test';

/**
 * `pnpm case-study:shots`: the screens and the states the case study talks about, from the
 * running demo (`pnpm demo:up`), at twice the pixels, into case-study/shots. Dark, like the
 * portfolio, with a few in light and on a phone. It makes a copy and changes nothing else.
 */
interface Demo {
  url: string;
  password: string;
  people: Record<'admin' | 'reviewer' | 'developer', string>;
}
const root = join(import.meta.dirname, '../../..');
const demo = JSON.parse(readFileSync(join(root, 'demo/.state/state.json'), 'utf8')) as Demo;
const folder = join(root, 'case-study/shots');

type Who = keyof Demo['people'] | 'nobody';
type Look = { scheme?: 'light' | 'dark'; phone?: boolean };

async function signedIn(browser: Browser, who: Who, { phone = false }: Look = {}): Promise<Page> {
  const context = await browser.newContext({
    baseURL: demo.url,
    viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    deviceScaleFactor: phone ? 3 : 2,
    isMobile: phone,
    hasTouch: phone,
  });
  const page = await context.newPage();
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  if (who === 'nobody') return page;
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(demo.people[who]);
  await page.getByLabel('Password').fill(demo.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/sign-in/);
  return page;
}

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
}

async function shoot(page: Page, name: string, { scheme = 'dark' }: Look = {}): Promise<void> {
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
  await settle(page);
  await page.screenshot({ path: join(folder, `${name}.png`) });
}

async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await settle(page);
}

/** Scrolls so that an opened row sits near the top, with its panel below it. */
async function toTop(page: Page, row: Locator): Promise<void> {
  await row.evaluate((element) => {
    element.scrollIntoView({ block: 'start' });
    window.scrollBy(0, -140);
  });
  await settle(page);
}

test.beforeAll(() => {
  mkdirSync(folder, { recursive: true });
});

test('reviewer', async ({ browser }) => {
  const page = await signedIn(browser, 'reviewer');
  await open(page, '/');
  await shoot(page, 'copies');
  await shoot(page, 'copies-light', { scheme: 'light' });

  await page.getByRole('button', { name: 'Open review' }).click();
  await shoot(page, 'copy-open');
  await page.getByRole('button', { name: 'Close review' }).click();

  await open(page, '/columns');
  await shoot(page, 'columns');
  await shoot(page, 'columns-light', { scheme: 'light' });
  await page.getByRole('button', { name: /^More/ }).first().click();
  await toTop(page, page.getByRole('button', { name: /^Close/ }).first());
  await shoot(page, 'column-waiting');
  await page
    .getByRole('button', { name: /^Close/ })
    .first()
    .click();
  await page
    .getByRole('button', { name: /^Change/ })
    .nth(2)
    .click();
  await toTop(page, page.getByRole('button', { name: /^Close/ }).first());
  await shoot(page, 'column-change');
  await page
    .getByRole('button', { name: /^Close/ })
    .first()
    .click();

  const together = page.getByRole('region', { name: 'Decide together' });
  await together.getByRole('button').first().click();
  await shoot(page, 'columns-together');

  await open(page, '/columns');
  await page
    .getByRole('list', { name: 'Tables' })
    .getByRole('button', { name: /^sales\.orders\b/ })
    .click();
  await shoot(page, 'columns-orders');

  await open(page, '/slice');
  await shoot(page, 'slice');
  await page.getByText('Always include, and the row limit').click();
  await shoot(page, 'slice-include');
  await page.getByText('Always include, and the row limit').click();
  await page.getByText('Good to know').scrollIntoViewIfNeeded();
  await page.mouse.wheel(0, 500);
  await shoot(page, 'slice-tree');

  await open(page, '/proof');
  await shoot(page, 'proof');
  await shoot(page, 'proof-light', { scheme: 'light' });
  await page.getByText(/^Links that are empty/).click();
  await page.mouse.wheel(0, 300);
  await shoot(page, 'proof-links');

  await open(page, '/history');
  await shoot(page, 'history');

  // A copy of its own: it is checked, then opened with its connection.
  await open(page, '/');
  await page.getByRole('button', { name: 'Get a fresh copy' }).click();
  await page.waitForTimeout(400);
  await shoot(page, 'copy-making');
  await expect(page.getByText('Preparing your copy')).toBeHidden({ timeout: 60_000 });
  await shoot(page, 'copy-new');
  await page.context().close();
});

test('admin', async ({ browser }) => {
  const page = await signedIn(browser, 'admin');
  await open(page, '/database');
  await shoot(page, 'database');
  await page.mouse.wheel(0, 900);
  await shoot(page, 'database-more');
  await open(page, '/connect');
  await shoot(page, 'connect');
  await open(page, '/people');
  await shoot(page, 'people');
  await open(page, '/limits');
  await shoot(page, 'limits');
  await page.context().close();
});

test('developer', async ({ browser }) => {
  const page = await signedIn(browser, 'developer');
  await open(page, '/');
  await shoot(page, 'copies-developer');
  await page.context().close();
});

test('phone', async ({ browser }) => {
  const page = await signedIn(browser, 'reviewer', { phone: true });
  for (const [name, path] of [
    ['phone-copies', '/'],
    ['phone-columns', '/columns'],
    ['phone-proof', '/proof'],
  ] as const) {
    await open(page, path);
    await shoot(page, name);
  }
  await page.context().close();
});

test('sign-in and welcome', async ({ browser }) => {
  const nobody = await signedIn(browser, 'nobody');
  await open(nobody, '/sign-in');
  await shoot(nobody, 'sign-in');

  const admin = await signedIn(browser, 'admin');
  const people = await admin.request.get('/v1/people?limit=200');
  const { items } = (await people.json()) as { items: { id: string; joined: boolean }[] };
  const waiting = items.find(({ joined }) => !joined);
  if (!waiting) throw new Error('the demo has nobody waiting to join');
  const answer = await admin.request.post(`/v1/people/${waiting.id}/invitation`, {
    headers: { 'x-decoyline-request': '1' },
  });
  const { link } = (await answer.json()) as { link: string };
  await nobody.goto(link);
  await expect(nobody.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await shoot(nobody, 'welcome');
});
