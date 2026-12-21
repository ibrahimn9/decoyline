import { defineConfig, devices } from '@playwright/test';

const PORT = 5184;

/**
 * Runs against the real product with an invented source: `pnpm build` first, and Docker is needed.
 * One worker, because the tests of a file follow one another on the same installation.
 */
export default defineConfig({
  testDir: './e2e',
  forbidOnly: true,
  workers: 1,
  timeout: 60_000,
  reporter: [['list']],
  outputDir: 'test-results',
  use: {
    ...devices['Desktop Chrome'],
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1180, height: 820 },
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `node e2e/stack.ts ${PORT}`,
    url: `http://localhost:${PORT}/readyz`,
    timeout: 120_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 30_000 },
  },
});
