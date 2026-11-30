import { loadAdminUrl, loadServerConfig } from '../src/config.js';
import { resetDatabase } from '../src/db/reset.js';

/** Setup/reset command, separate from server startup: drops, migrates and seeds. */
const { databaseUrl } = loadServerConfig();
const { database } = await resetDatabase(loadAdminUrl(), databaseUrl);
process.stderr.write(`Database "${database}" reset: schema migrated and seed data loaded.\n`);
