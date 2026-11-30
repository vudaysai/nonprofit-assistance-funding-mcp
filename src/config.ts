import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Local-only defaults so host mode works after `make up` with no extra setup. */
export const DEFAULT_DATABASE_URL =
  'postgres://app_runtime:app_runtime_local_only@127.0.0.1:55432/assistance_funding';
export const DEFAULT_DATABASE_ADMIN_URL = 'postgres://postgres:postgres@127.0.0.1:55432/postgres';

/** Role names are fixed because the migration grants privileges to them by name. */
export const OWNER_ROLE = 'app_owner';
export const APP_ROLE = 'app_runtime';

export interface ServerConfig {
  databaseUrl: string;
  /** Trusted fixture identity chosen by the launcher. Undefined when missing/blank. */
  staffId: string | undefined;
  logLevel: string;
}

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const staffId = env.STAFF_ID?.trim();
  return {
    databaseUrl: env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
    staffId: staffId ? staffId : undefined,
    logLevel: env.LOG_LEVEL ?? 'info',
  };
}

export function loadAdminUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.DATABASE_ADMIN_URL ?? DEFAULT_DATABASE_ADMIN_URL;
}

/** Repository root (the folder holding package.json), for both tsx and compiled dist runs. */
export function projectRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('Could not locate project root (package.json)');
    dir = parent;
  }
}
