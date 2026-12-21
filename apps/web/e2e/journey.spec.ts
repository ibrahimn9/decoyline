// The way from an empty installation to a copy, on the real product: flows A to D of the UI map.

import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { withClient } from '@decoyline/testing';

import { fromMenu, installation, look, place, watch } from './support.ts';

test.describe.configure({ mode: 'serial' });

let context: BrowserContext;
let page: Page;
let problems: string[];

test.beforeAll(async ({ browser }) => {
  context = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  problems = watch(context);
  page = await context.newPage();
});
test.afterEach(() => {
  expect(problems).toEqual([]);
});
test.afterAll(() => context.close());

test('the first admin sets a password and connects a database', async () => {
  const { welcomeLink, source } = installation();
  await page.goto(welcomeLink);
  await look(page, 'welcome');
  await page.getByLabel('Name').fill('Ada Example');
  await page.getByLabel('Email').fill('ada@example.com');
  await page.getByLabel('New password').fill('invented-password-1');
  await page.getByLabel('The same password again').fill('invented-password-1');
  await page.getByRole('button', { name: 'Save the password' }).click();

  await expect(page.getByRole('heading', { name: 'Connect a database' })).toBeVisible();
  await look(page, 'connect');
  await page.getByLabel('Name').fill('shop_production');
  await page.getByLabel('Host').fill(source.host);
  await page.getByLabel('Port').fill(source.port);
  await page.getByLabel('Database', { exact: true }).fill(source.database);
  await page.getByLabel('User').fill(source.username);
  await page.getByLabel('Password').fill(source.password);
  await page.getByLabel('TLS').selectOption('disable');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();

  await expect(page.getByText('This account can only read')).toBeVisible({ timeout: 30_000 });
  await look(page, 'database');
  await place(page, 'Copies').click();
  await expect(page.getByRole('listitem').filter({ hasText: 'Decide about' })).toHaveAttribute(
    'aria-current',
    'step',
  );
  await look(page, 'first-steps');
});

test('a reviewer decides about every column', async () => {
  await page.getByRole('link', { name: 'Decide', exact: true }).click();
  await expect(page.getByRole('heading', { name: /columns need a decision/ })).toBeVisible();
  await page.getByRole('button', { name: /^crm\.customers/ }).click();
  await look(page, 'columns');

  // One click masks, and one takes it back.
  const row = (name: string) =>
    page
      .locator('tbody')
      .filter({ has: page.getByRole('group', { name: `Decide about ${name}` }) });
  await row('email').getByRole('button', { name: 'Mask it' }).click();
  await expect(page.getByText('email is masked now.')).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText('It is as it was before.')).toBeVisible();
  await expect(row('email')).toBeVisible();

  // Real values of something personal need a reason.
  await row('email').getByRole('button', { name: 'Keep it' }).click();
  await expect(page.getByLabel(/Why can the real values/)).toBeFocused();
  await look(page, 'columns-keep');
  await page.getByRole('button', { name: 'Cancel' }).click();

  // All that look alike together. JSON stays: each field has its own rule.
  const together = page.getByRole('region', { name: 'Decide together' });
  const lines = together.getByRole('button', { expanded: false });
  for (let left = await lines.count(); left > 0; left -= 1) {
    const isEmail = (await lines.first().innerText()).startsWith('Email');
    await lines.first().click();
    if (isEmail) await look(page, 'columns-together');
    await together.getByRole('checkbox', { name: 'All of them' }).check();
    await together.getByRole('button', { name: /^(Mask|Keep|Leave out) \d/ }).click();
    await expect(page.getByText(/columns? (is|are) (masked|kept|left out) now/)).toBeVisible();
    await expect(together.getByRole('button', { expanded: true })).toHaveCount(0);
    await expect(lines).toHaveCount(left - 1);
  }

  await expect(page.getByRole('heading', { name: '4 columns need a decision' })).toBeVisible();
  for (let left = 4; left > 0; left -= 1) {
    await page
      .getByRole('button', { name: /to decide$/ })
      .filter({ hasNotText: 'Definitions' })
      .first()
      .click();
    await page.getByRole('button', { name: 'Mask it', exact: true }).first().click();
    if (left === 4) {
      await page
        .getByRole('group', { name: /^Fields/ })
        .getByRole('combobox')
        .first()
        .selectOption('keep');
      await look(page, 'columns-json');
    }
    await page.getByRole('button', { name: 'Mask it like this' }).click();
    await expect(page.getByText('is masked now.')).toBeVisible();
  }
  await expect(page.getByRole('heading', { name: 'Every column has a decision' })).toBeVisible();

  // What was decided, by whom, and the way back.
  await page.getByRole('button', { name: /^crm\.customers/ }).click();
  await page.getByRole('button', { name: 'Change email' }).click();
  await expect(page.getByText('Masked, email by Ada Example').first()).toBeVisible();
  await look(page, 'columns-decided');
});

test('a reviewer decides about definitions', async () => {
  await page.getByRole('button', { name: /^Definitions/ }).click();
  await look(page, 'definitions');
  const first = page.getByRole('row').nth(1);
  await first.getByRole('button', { name: 'Leave it out' }).click();
  await first.getByLabel('Why leave it out?').fill('Nobody needs it for tests');
  await first.getByRole('button', { name: 'Leave it out' }).last().click();
  await expect(first.getByText('Left out')).toBeVisible();
});

test('a reviewer takes a slice and counts its rows', async () => {
  await place(page, 'Slice').click();
  await look(page, 'slice-empty');
  await page.getByLabel('Start from').selectOption({ label: await customers() });
  await page.getByLabel('Share of customers').fill('10');
  await page.getByRole('button', { name: 'Save and count the rows' }).click();
  await expect(page.getByText(/rows in a copy/)).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'orders', exact: true }).click();
  await look(page, 'slice');
});

const customers = async () => {
  const names = await page.getByLabel('Start from').getByRole('option').allInnerTexts();
  return names.find((name) => name.startsWith('crm.customers,')) ?? '';
};

/** Changes a column that has a decision to its real values, with a reason. */
async function keepColumn(table: string, column: string): Promise<void> {
  await page.getByRole('button', { name: new RegExp(`^${table.replace('.', '\\.')}`) }).click();
  await page.getByRole('button', { name: `Change ${column}`, exact: true }).click();
  const choices = page.getByRole('group', { name: `Decide about ${column}`, exact: true });
  await choices.getByRole('button', { name: 'Keep it' }).click();
  const reason = page.getByLabel(/Why can the real values/);
  await expect(reason.or(page.getByText(`${column} is kept now.`))).toBeVisible();
  if (await reason.isVisible()) {
    await reason.fill('A short code that says nothing about a person');
    await page.getByRole('button', { name: 'Keep the real values' }).click();
  }
  await expect(page.getByText(`${column} is kept now.`)).toBeVisible();
  await page.getByRole('button', { name: `Close ${column}`, exact: true }).click();
}

test('what would stop the refresh is said before it, and can be put right', async () => {
  const stops = page.getByRole('alert').filter({ hasText: 'The refresh would stop' });
  await expect(stops.getByRole('listitem')).toHaveCount(4);
  await place(page, 'Columns').click();
  for (const [table, column] of [
    ['types.key_smallint', 'id'],
    ['types.key_users', 'smallint_id'],
    ['crm.attachments', 'subject_type'],
    ['types.mandatory', 'm_checked'],
    ['sales.countries', 'code'],
  ] as const) {
    await keepColumn(table, column);
  }
  await place(page, 'Slice').click();
  await page.getByRole('button', { name: 'Count the rows' }).click();
  await expect(stops).toBeHidden({ timeout: 30_000 });
});

test('the first refresh, and a copy that works', async () => {
  await place(page, 'Copies').click();
  await look(page, 'first-steps-ready');
  await page.getByRole('button', { name: 'Start the first refresh' }).click();
  await expect(page.getByText('A refresh is running.')).toBeVisible();
  await page.getByRole('button', { name: 'Get a fresh copy' }).click({ timeout: 45_000 });
  await expect(page.getByText('We can’t show it again.')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Passed' })).toBeVisible({ timeout: 30_000 });
  await look(page, 'copies-new');

  // The command on the screen is what a developer pastes.
  const command = await page.getByText(/^psql "postgresql:/).innerText();
  const address = /"(.*)"/.exec(command)?.[1] ?? '';
  const count = await withClient(address, async (client) => {
    const { rows } = await client.query<{ n: number }>(
      'SELECT count(*)::integer AS n FROM crm.customers',
    );
    return rows[0]?.n;
  });
  expect(count).toBeGreaterThan(0);

  await page.reload();
  await expect(page.getByRole('cell', { name: 'Passed' })).toBeVisible();
  expect(await page.content()).not.toContain(new URL(address).password);
});

test('the owner renames, shares, keeps, starts over and deletes a copy', async () => {
  await page.getByRole('button', { name: /^Open/ }).click();
  await page.getByRole('button', { name: 'Rename' }).click();
  await page.getByLabel('New name').fill('for-the-invoices');
  await page.getByRole('button', { name: 'Save the name' }).click();
  await expect(page.getByRole('cell', { name: 'for-the-invoices', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Share with everyone here' }).click();
  await expect(page.getByText('· shared')).toBeVisible();
  await page.getByRole('button', { name: 'New password' }).click();
  await expect(page.getByText('We can’t show it again.')).toBeVisible();
  await page.getByRole('button', { name: 'Start over' }).click();
  await expect(page.getByRole('button', { name: 'No', exact: true })).toBeFocused();
  await look(page, 'copies-open');
  await page.getByRole('button', { name: 'Start over' }).click();
  await expect(page.getByRole('cell', { name: 'Starting over' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Passed' })).toBeVisible({ timeout: 30_000 });

  await page.getByRole('button', { name: 'Get a fresh copy' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Passed' })).toHaveCount(2, {
    timeout: 30_000,
  });
  await page.getByRole('button', { name: 'Delete', exact: true }).first().click();
  await page.getByRole('button', { name: 'Delete it' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Passed' })).toHaveCount(1, {
    timeout: 30_000,
  });
});

test('the proof says what was checked', async () => {
  await place(page, 'Proof').click();
  await expect(page.getByRole('heading', { name: 'No original value found' })).toBeVisible();
  await look(page, 'proof');
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download report' }).click();
  expect((await download).suggestedFilename()).toMatch(/^decoyline-check-.*\.json$/);
});

test('an invited developer sees what a developer may', async ({ browser }) => {
  await fromMenu(page, 'Ada Example', 'People');
  await page.getByRole('button', { name: 'Invite a person' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Dev Example');
  await page.getByLabel('Email').fill('dev@example.com');
  await page.getByRole('button', { name: 'Make the link' }).click();
  const link = await page.getByText(/^http.*\/welcome#/).innerText();
  await page
    .getByRole('row', { name: /Dev Example/ })
    .getByRole('combobox')
    .selectOption('developer');
  await expect(page.getByRole('row', { name: /Dev Example/ }).getByRole('combobox')).toBeEnabled();
  await look(page, 'people');

  const theirs = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  const seen = watch(theirs);
  const dev = await theirs.newPage();
  await dev.goto(link);
  await look(dev, 'invited');
  await dev.getByLabel('New password').fill('invented-password-2');
  await dev.getByLabel('The same password again').fill('invented-password-2');
  await dev.getByRole('button', { name: 'Save the password' }).click();

  // The shared copy, and one click for one of their own.
  await expect(dev.getByRole('cell', { name: 'Ada Example · shared' })).toBeVisible();
  await expect(place(dev, 'Slice')).toBeHidden();
  await expect(dev.getByRole('button', { name: 'Refresh now' })).toBeHidden();
  await dev.getByRole('button', { name: 'Get a fresh copy' }).click();
  await expect(dev.getByRole('row').filter({ hasText: 'Passed' })).toHaveCount(2, {
    timeout: 30_000,
  });
  await look(dev, 'copies-developer');
  await place(dev, 'Columns').click();
  await expect(dev.getByRole('heading', { name: 'Every column has a decision' })).toBeVisible();
  await expect(dev.getByRole('button', { name: /^(Mask|Keep|Change|More)/ })).toHaveCount(0);
  await look(dev, 'columns-developer');
  await dev.goto(page.url().replace('/people', '/slice'));
  await look(dev, 'refused');

  // Disabling ends their session.
  await page
    .getByRole('row', { name: /Dev Example/ })
    .getByRole('button', { name: 'Disable' })
    .click();
  await page.getByRole('button', { name: 'Disable them' }).click();
  await expect(page.getByRole('cell', { name: 'Disabled' })).toBeVisible();
  await dev.reload();
  await expect(dev.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  expect(seen).toEqual([]);
  await theirs.close();
});

test('a new column needs a decision, and a withdrawn refresh closes its copies', async () => {
  await withClient(installation().sourceAdminUrl, (client) =>
    client.query('ALTER TABLE crm.customers ADD COLUMN loyalty_note text'),
  );
  await place(page, 'Copies').click();
  await page.getByRole('button', { name: 'Refresh now' }).click();
  await look(page, 'copies-refreshing');
  await expect(place(page, 'Columns')).toContainText('1', { timeout: 45_000 });
  await place(page, 'Columns').click();
  await expect(page.getByRole('heading', { name: '1 new column needs a decision' })).toBeVisible();
  await look(page, 'columns-new');
  await place(page, 'Proof').click();
  await expect(page.getByText('1, left out')).toBeVisible({ timeout: 45_000 });

  await page.getByRole('table').getByRole('link').last().click();
  await expect(
    page.getByRole('heading', { name: 'Leak check for an earlier refresh' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Withdraw this refresh' }).click();
  await expect(page.getByText(/will close|No open copy uses it/)).toBeVisible();
  await page.getByLabel('Why?').fill('crm.customers.note was kept by mistake');
  await look(page, 'proof-withdraw');
  await page.getByRole('button', { name: 'Withdraw it' }).click();
  await expect(page.getByText('This refresh was withdrawn')).toBeVisible();
  await expect(page.getByText('No original value found')).toBeHidden();
  await look(page, 'proof-withdrawn');
});

test('settings, limits and history', async () => {
  await fromMenu(page, 'Ada Example', 'Database settings');
  await page.getByLabel('Refresh', { exact: true }).selectOption({ label: 'Every day' });
  await page.getByRole('button', { name: 'Save the schedule' }).click();
  await page.getByLabel('Name of the new token').fill('nightly-tests');
  await page.getByRole('button', { name: 'Create a token' }).click();
  await expect(page.getByText('Copy the token of nightly-tests now')).toBeVisible();
  await look(page, 'database-token');

  await fromMenu(page, 'Ada Example', 'Default limits');
  await page.getByLabel('Copies a person or token may have').fill('5');
  await page.getByRole('button', { name: 'Save the limits' }).click();
  await expect(page.getByText('Saved')).toBeVisible();
  await look(page, 'limits');

  await fromMenu(page, 'Ada Example', 'History');
  await expect(page.getByText('made the token')).toBeVisible();
  await look(page, 'history');
  await page.getByRole('button', { name: 'Ada Example' }).click();
  await look(page, 'menu');
});
