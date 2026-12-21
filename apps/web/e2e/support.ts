import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { AxeBuilder } from '@axe-core/playwright';
import { expect } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';

/** What `stack.ts` wrote about the installation that runs. */
export interface Installation {
  url: string;
  welcomeLink: string;
  source: { host: string; port: string; database: string; username: string; password: string };
  sourceAdminUrl: string;
}
export const installation = () =>
  JSON.parse(
    readFileSync(join(import.meta.dirname, '../.stack/state.json'), 'utf8'),
  ) as Installation;

export const ADMIN = { email: 'ada@example.com', password: 'invented-password-1' };

/** Collects what no page may do: fail, warn, or ask another address for something (NFR-SAF-06). */
export function watch(context: BrowserContext): string[] {
  const problems: string[] = [];
  context.on('weberror', (error) => problems.push(error.error().message));
  context.on('console', (message) => {
    // The browser writes a line of its own for every answer from 400 up. Those are for the page.
    const isAnswer = message.text().startsWith('Failed to load resource');
    if (['error', 'warning'].includes(message.type()) && !isAnswer) problems.push(message.text());
  });
  context.on('request', (request) => {
    const { protocol, hostname } = new URL(request.url());
    if (protocol !== 'data:' && hostname !== 'localhost') problems.push(request.url());
  });
  return problems;
}

/** Text and controls that run past the window, unless they are in something that scrolls. */
const cutOff = (page: Page) =>
  page.evaluate(() => {
    const scrolls = (element: Element): boolean =>
      element.parentElement !== null &&
      element.parentElement !== document.body &&
      (getComputedStyle(element.parentElement).overflowX !== 'visible' ||
        scrolls(element.parentElement));
    const wide = document.documentElement.scrollWidth > innerWidth ? ['the page scrolls'] : [];
    const past = [...document.querySelectorAll('main :not(:has(*)), header :not(:has(*))')].filter(
      (element) => element.getBoundingClientRect().right > innerWidth + 1 && !scrolls(element),
    );
    return [...wide, ...past.map(({ outerHTML }) => outerHTML.slice(0, 200))];
  });

const LOOKS = [
  { name: 'light', colorScheme: 'light', width: 1180, height: 820 },
  { name: 'dark', colorScheme: 'dark', width: 1180, height: 820 },
  { name: 'phone', colorScheme: 'light', width: 390, height: 780 },
  { name: 'phone-dark', colorScheme: 'dark', width: 390, height: 780 },
] as const;

/**
 * The screen as it is now, in light and dark, on a desktop and a phone (FR-UI-03): no
 * accessibility fault, and nothing that makes the page scroll sideways. The pictures are kept in
 * `test-results/looks`.
 */
export async function look(page: Page, name: string): Promise<void> {
  const size = page.viewportSize();
  for (const { name: how, colorScheme, width, height } of LOOKS) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: join(import.meta.dirname, `../test-results/looks/${name}-${how}.png`),
      fullPage: true,
    });
    const { violations } = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
      .analyze();
    const faults = violations.map(({ id, nodes }) => `${id}: ${nodes[0]?.html ?? ''}`);
    expect.soft(faults, `${name}, ${how}`).toEqual([]);
    expect.soft(await cutOff(page), `${name}, ${how}: past the edge`).toEqual([]);
  }
  await page.emulateMedia({ colorScheme: null, reducedMotion: null });
  if (size) await page.setViewportSize(size);
}

export async function signIn(page: Page, { email, password } = ADMIN): Promise<void> {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

export const place = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Places' }).getByRole('link', { name });

/** Opens a page from the menu under the person's name. */
export async function fromMenu(page: Page, person: string, name: string): Promise<void> {
  await page.getByRole('button', { name: person }).click();
  await page.getByRole('link', { name, exact: true }).click();
}
