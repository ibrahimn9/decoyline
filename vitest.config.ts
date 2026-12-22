import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // NFR-QLT-01 asks this of the logic that decides what is copied and how: `pnpm coverage`.
    coverage: {
      provider: 'v8',
      include: ['packages/engine/src/{slice,mask,detect}/**/*.ts'],
      reporter: ['text-summary', 'json-summary'],
    },
    projects: [
      {
        test: {
          name: 'unit',
          include: ['{apps,packages,tooling}/**/*.test.ts'],
          exclude: ['**/node_modules/**', '**/dist/**', '**/*.int.test.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          include: ['{apps,packages}/**/*.int.test.ts'],
          exclude: ['**/node_modules/**', '**/dist/**'],
          testTimeout: 60_000,
          hookTimeout: 180_000,
          // Each file may start its own PostgreSQL; more at once would crowd a laptop.
          maxWorkers: 3,
          // Unit tests first when both run together.
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
