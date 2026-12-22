import { defineConfig, devices } from '@playwright/test';

/**
 * `pnpm demo:screenshots`: every screen of the running demo (`pnpm demo:up`), in light and dark,
 * into demo/screenshots at the root of the repository.
 */
export default defineConfig({
  testDir: './demo',
  forbidOnly: true,
  workers: 1,
  timeout: 300_000,
  reporter: [['list']],
  outputDir: 'test-results/demo',
  use: {
    ...devices['Desktop Chrome'],
    viewport: { width: 1280, height: 840 },
    deviceScaleFactor: 1,
  },
});
