import { defineConfig } from 'vitest/config';

export default defineConfig({
  oxc: {
    jsx: {
      runtime: 'automatic',
      importSource: 'preact',
    },
  },
  test: {
    include: ['test/**/*.test.{ts,tsx}'],
    testTimeout: 20_000,
    coverage: {
      provider: 'v8',
      include: ['src/core/**', 'src/drivers/**', 'src/host/protocolRouter.ts'],
      exclude: ['src/drivers/sqlite/sqliteWorker.ts'],
    },
  },
});
