import { resetDatabase } from '../src/db/reset.js';
import { TEST_DATABASE_ADMIN_URL, TEST_DATABASE_URL } from './test-env.js';

/** Creates/resets the dedicated test database once per run (seed data included). */
export default async function setup(): Promise<void> {
  await resetDatabase(TEST_DATABASE_ADMIN_URL, TEST_DATABASE_URL);
}
