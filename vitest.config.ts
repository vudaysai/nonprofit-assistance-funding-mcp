import { defineConfig } from 'vitest/config';
import { TEST_DATABASE_ADMIN_URL, TEST_DATABASE_URL } from './tests/test-env.js';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/global-setup.ts'],
    // All suites share one Postgres test database, so files run one at a time.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: {
      DATABASE_URL: TEST_DATABASE_URL,
      DATABASE_ADMIN_URL: TEST_DATABASE_ADMIN_URL,
      LOG_LEVEL: 'silent',
    },
  },
});
