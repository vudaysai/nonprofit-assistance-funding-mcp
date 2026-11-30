/** Test database URLs. Overridable for the dev container (compose sets TEST_*). */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://app_runtime:app_runtime_local_only@127.0.0.1:55432/assistance_funding_test';
export const TEST_DATABASE_ADMIN_URL =
  process.env.TEST_DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@127.0.0.1:55432/postgres';
