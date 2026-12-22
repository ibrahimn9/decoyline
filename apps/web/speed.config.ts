import { defineConfig, devices } from '@playwright/test';

const PORT = 5186;

/**
 * NFR-PERF-04, by `pnpm screens:measure`: how fast the screens answer when a database has 2,000
 * columns. On the real product, like the browser tests: `pnpm build` first, and Docker is needed.
 */
export default defineConfig({
  testDir: './speed',
  forbidOnly: true,
  workers: 1,
  timeout: 600_000,
  reporter: [['list']],
  outputDir: 'test-results/speed',
  use: {
    ...devices['Desktop Chrome'],
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1180, height: 820 },
  },
  webServer: {
    command: `node speed/stack.ts ${PORT}`,
    url: `http://localhost:${PORT}/readyz`,
    timeout: 180_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 30_000 },
  },
});
