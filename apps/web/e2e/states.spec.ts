// States that take days or an accident to happen, with played answers. The rest is the real thing.

import { expect, test } from '@playwright/test';

import { check, copy, DAY, play, refresh, session, shop, unforeseen } from './played.ts';
import { look, watch } from './support.ts';

const HOUR = DAY / 24;
let problems: string[];
test.beforeEach(({ context }) => {
  problems = watch(context);
});
test.afterEach(() => {
  expect(problems).toEqual([]);
  expect(unforeseen.splice(0)).toEqual([]);
});

const WEEK = [
  copy(1, 'Ada', 0.02, { shared: true }),
  copy(2, 'Yassine', 1),
  copy(3, 'Salma', 2),
  copy(4, 'Omar', 4),
  copy(5, 'Lina', 6.4),
];

test('a week of copies, the freshest highest', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await play(page, { copies: WEEK, refreshes: [refresh(1, 0.02 * DAY)] });
  await page.goto('/');
  await expect(page.locator('.dk')).toHaveCount(5);
  const heights = await page
    .locator('.dk')
    .evaluateAll((ducks) => ducks.map((duck) => duck.getBoundingClientRect().top));
  expect(heights).toEqual([...heights].sort((a, b) => a - b));
  await look(page, 'copies-week');

  // On a wide screen the water reaches both edges, as the line under the header does.
  await page.setViewportSize({ width: 1700, height: 900 });
  const water = await page.locator('.pond .w').boundingBox();
  expect(water).toMatchObject({ x: 0, width: 1700 });
});

test('past eight copies the water shows yours and the shared ones, the table all', async ({
  page,
}) => {
  const many = Array.from({ length: 12 }, (_, i) =>
    copy(i + 1, i === 0 ? 'Ada' : `Dev${i}`, i / 2, { shared: i === 3 }),
  );
  await play(page, { copies: many, refreshes: [refresh(1, HOUR)] });
  await page.goto('/');
  await expect(page.locator('.dk')).toHaveCount(2);
  await expect(page.getByRole('button', { name: /^Open/ })).toHaveCount(12);
});

test('a copy that is prepared, one that ends today, one that is closed', async ({ page }) => {
  await play(page, {
    copies: [
      copy(1, 'Ada', 0, { state: 'requested', rows: null, size_bytes: null }),
      copy(2, 'Ada', 6.49, { name: 'ada_old' }),
      copy(3, 'Ada', 3, { name: 'ada_closed', state: 'closed', why: 'Its refresh was withdrawn.' }),
    ],
    refreshes: [refresh(1, HOUR)],
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open ada_copy' }).click();
  await expect(page.getByText('Nobody can connect before it is done')).toBeVisible();
  await page.getByRole('button', { name: 'Open ada_old' }).click();
  await expect(page.getByText('Ends in 12 hours')).toBeVisible();
  await page.getByRole('button', { name: 'Open ada_closed' }).click();
  await expect(page.getByText('Its refresh was withdrawn.')).toBeVisible();
  await look(page, 'copies-states');
});

const FAILED = refresh(2, 2 * HOUR, {
  state: 'failed',
  waiting_columns: 1,
  check_passed: false,
  error: { step: 'check', message: 'The leak check found original values in crm.customers.note.' },
});
const FOUND = check(FAILED.id, {
  passed: false,
  findings: [
    {
      kind: 'original',
      place: 'crm.customers.note',
      message: 'An original value of crm.customers.email is in this column.',
      count: 3,
    },
  ],
});

test('a refresh that failed its check: what is found, what still works, what to do', async ({
  page,
}) => {
  await play(page, {
    source: shop({ waiting: 1 }),
    copies: WEEK.slice(1),
    refreshes: [FAILED, refresh(1, DAY)],
    checks: { [FAILED.id]: FOUND },
  });
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('Your copies still work');
  await look(page, 'copies-failed');
  await page.getByRole('link', { name: 'See what to do' }).click();
  await expect(page.getByRole('heading', { name: /^Failed: / })).toBeVisible();
  await look(page, 'proof-failed');
  await expect(page.getByRole('link', { name: /Review this column/ })).toHaveAttribute(
    'href',
    /\/columns\?column=crm\.customers\.note&source=/,
  );
});

test('a developer reads what failed, without the ways to change it', async ({ page }) => {
  await play(page, {
    session: session('developer'),
    source: shop({ role: 'developer', address: undefined, settings: undefined }),
    refreshes: [FAILED],
    checks: { [FAILED.id]: FOUND },
  });
  await page.goto('/');
  await expect(page.getByText('There is no data to copy yet')).toBeVisible();
  await page.getByRole('link', { name: 'Proof' }).click();
  await expect(page.getByRole('heading', { name: /^Failed: / })).toBeVisible();
  await expect(page.getByRole('link', { name: /Review this column/ })).toHaveCount(0);
});

test('a refresh that runs says how far it is', async ({ page }) => {
  const table = (name: string, chosen: number, loaded: number) => ({
    ...{ table: `crm.${name}`, rows_chosen: chosen, rows_read: loaded, rows_loaded: loaded },
    links_emptied: 0,
  });
  await play(page, {
    copies: WEEK.slice(1),
    refreshes: [
      refresh(3, 4 * 60_000, {
        ...{ state: 'building', step: 'load', finished_at: null, check_passed: null, rows: null },
        tables: [table('customers', 3684, 3684), table('orders', 22_050, 9800)],
      }),
      refresh(1, DAY),
    ],
  });
  await page.goto('/');
  await expect(page.getByText('1 of 2 tables, 13,484 of 25,734 rows')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Get a fresh copy' })).toBeEnabled();
  await look(page, 'copies-running');
});

test('a source that can’t be read says why, with the SQL that fixes it', async ({ page }) => {
  await play(page, {
    source: shop({
      state: 'failed',
      read_error: {
        code: 'source_can_write',
        message: 'This account can change production.',
        problems: [
          {
            problem: 'It can write to crm.customers.',
            fix: 'REVOKE INSERT, UPDATE, DELETE ON crm.customers FROM decoyline_reader;',
          },
        ],
      },
    }),
  });
  await page.goto('/database');
  await expect(page.getByRole('alert')).toContainText('This account can change production.');
  await look(page, 'database-failed');
});

test('several databases are a choice, and each address keeps its own', async ({ page }) => {
  await play(page, { session: session('admin', 2), copies: WEEK, refreshes: [refresh(1, HOUR)] });
  await page.goto('/');
  await look(page, 'copies-databases');
  await page.getByLabel('Database', { exact: true }).selectOption('crm_production');
  await expect(page).toHaveURL(/source=/);
  await expect(
    page.getByRole('heading', { name: 'This doesn’t exist' }).or(page.getByRole('alert')),
  ).toBeVisible();
});

test('nobody without a role sees a database', async ({ page }) => {
  await play(page, { session: { ...session('developer'), sources: [] } });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'No database yet' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Places' })).toHaveCount(0);
});

test('an answer that fails says what happened and offers to try again', async ({ page }) => {
  await play(page, { broken: { path: '/copies', code: 'not_ready' } });
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('Decoyline can’t work right now');
  await look(page, 'error');
  await page.unroute('**/v1/**');
  await play(page, { copies: WEEK, refreshes: [refresh(1, HOUR)] });
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('.dk')).toHaveCount(5);
});

test('signing in: never which one was wrong, and back to the same page', async ({ page }) => {
  await play(page, { session: null });
  await page.goto('/proof?source=x');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await page.getByLabel('Email').fill('ada@example.com');
  await page.getByLabel('Password').fill('not-the-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('The email or the password is wrong.')).toBeVisible();
  await look(page, 'sign-in');
  // An address of another site isn't followed.
  await page.unroute('**/v1/**');
  await play(page, { refreshes: [refresh(1, HOUR)], copies: WEEK });
  await page.goto('/sign-in?back=//example.com/');
  await expect(page.getByRole('heading', { name: 'Copies of shop_production' })).toBeVisible();
});

test('the whole way with a keyboard', async ({ page }) => {
  const latest = refresh(1, HOUR);
  const checks = { [latest.id]: check(latest.id) };
  await play(page, { copies: WEEK, refreshes: [latest], checks });
  await page.goto('/');
  await expect(page.locator('.dk')).toHaveCount(5);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to the content' })).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Get a fresh copy' })).toBeFocused();

  // The menu opens, closes with Escape and gives the focus back.
  const menu = page.getByRole('button', { name: 'Ada Example' });
  await menu.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('link', { name: 'People' })).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Database settings' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  await expect(page.getByRole('link', { name: 'People' })).toBeHidden();

  // A question starts at the answer that changes nothing.
  await page.getByRole('button', { name: 'Open ada_copy' }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Delete', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'No', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeFocused();

  // A new place starts at its heading.
  await page.getByRole('link', { name: 'Proof' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
});

test('the theme a person chooses stays, and motion stops for who asks', async ({ page }) => {
  await play(page, { copies: WEEK, refreshes: [refresh(1, HOUR)] });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Ada Example' }).click();
  await page.getByLabel('Theme').selectOption('Dark');
  const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const dark = await background();
  await page.reload();
  await expect(page.locator('.dk')).toHaveCount(5);
  expect(await background()).toBe(dark);
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
});
