import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The fixture's own tests use node:test and must not be collected by Vitest.
  test: {
    exclude: ['**/node_modules/**', 'fixtures/**'],
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
