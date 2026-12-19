import { defineConfig, devices } from '@playwright/test';

const PORT = 5184;

/** Runs against the built files (`pnpm build` first), on a port of its own. */
export default defineConfig({
  testDir: './e2e',
  forbidOnly: true,
  reporter: [['list']],
  outputDir: 'test-results',
  use: { baseURL: `http://localhost:${PORT}`, trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'phone', use: { ...devices['Pixel 7'] } },
  ],
  webServer: {
    command: `pnpm exec vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
  },
});
