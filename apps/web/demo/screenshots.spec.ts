import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';

/** What demo/seed.ts wrote about the demo that runs. */
interface Demo {
  url: string;
  password: string;
  people: Record<'admin' | 'reviewer' | 'developer', string>;
}
const root = join(import.meta.dirname, '../../..');
const demo = JSON.parse(readFileSync(join(root, 'demo/.state/state.json'), 'utf8')) as Demo;
const folder = join(root, 'demo/screenshots');

type Who = keyof Demo['people'] | 'nobody';
/** Every screen, as the person who uses it. Welcome is reached through an invitation link. */
const SCREENS: { name: string; who: Who; path: string }[] = [
  { name: 'copies', who: 'reviewer', path: '/' },
  { name: 'columns', who: 'reviewer', path: '/columns' },
  { name: 'slice', who: 'reviewer', path: '/slice' },
  { name: 'proof', who: 'reviewer', path: '/proof' },
  { name: 'history', who: 'reviewer', path: '/history' },
  { name: 'database', who: 'admin', path: '/database' },
  { name: 'connect', who: 'admin', path: '/connect' },
  { name: 'people', who: 'admin', path: '/people' },
  { name: 'limits', who: 'admin', path: '/limits' },
  { name: 'sign-in', who: 'nobody', path: '/sign-in' },
];

async function signedIn(browser: Browser, who: Who): Promise<Page> {
  const context = await browser.newContext({ baseURL: demo.url });
  const page = await context.newPage();
  if (who === 'nobody') return page;
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(demo.people[who]);
  await page.getByLabel('Password').fill(demo.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/sign-in/);
  return page;
}

async function shoot(page: Page, name: string): Promise<void> {
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await page.waitForLoadState('networkidle');
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(folder, `${name}-${colorScheme}.png`) });
  }
}

test.beforeAll(() => {
  mkdirSync(folder, { recursive: true });
});

for (const { name, who, path } of SCREENS) {
  test(name, async ({ browser }) => {
    const page = await signedIn(browser, who);
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    await shoot(page, name);
    await page.context().close();
  });
}

test('welcome', async ({ browser }) => {
  // A new link for the person who was invited and hasn't joined: it opens the welcome screen.
  const admin = await signedIn(browser, 'admin');
  const people = await admin.request.get('/v1/people?limit=200');
  const { items } = (await people.json()) as { items: { id: string; joined: boolean }[] };
  const waiting = items.find(({ joined }) => !joined);
  if (!waiting) throw new Error('the demo has nobody waiting to join');
  const answer = await admin.request.post(`/v1/people/${waiting.id}/invitation`, {
    headers: { 'x-decoyline-request': '1' },
  });
  const { link } = (await answer.json()) as { link: string };
  const page = await signedIn(browser, 'nobody');
  await page.goto(link);
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await shoot(page, 'welcome');
});
