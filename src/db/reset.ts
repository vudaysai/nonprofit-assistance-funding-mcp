import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { APP_ROLE, OWNER_ROLE, projectRoot } from '../config.js';
import { FUNDS, NONPROFITS, PARTICIPANTS, STAFF } from './fixtures.js';

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * REQ-OPS-01: repeatable setup/reset, separate from normal server startup.
 * 1. Ensures roles app_owner (NOLOGIN, owns tables) and app_runtime (runtime login).
 * 2. Ensures the target database exists.
 * 3. Drops and recreates schema `app` as app_owner, applies migrations, seeds.
 * The database name and app_runtime password are taken from the runtime URL.
 */
export async function resetDatabase(adminUrl: string, appUrl: string): Promise<{ database: string }> {
  const target = new URL(appUrl);
  const database = decodeURIComponent(target.pathname.replace(/^\//, ''));
  const appUser = decodeURIComponent(target.username);
  const appPassword = decodeURIComponent(target.password);

  if (appUser !== APP_ROLE) throw new Error(`DATABASE_URL must connect as ${APP_ROLE}, got "${appUser}"`);
  if (!IDENTIFIER.test(database)) throw new Error(`Unsupported database name "${database}"`);
  if (!appPassword) throw new Error(`DATABASE_URL must include a password for ${APP_ROLE}`);

  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await ensureRole(admin, OWNER_ROLE, null);
    await ensureRole(admin, APP_ROLE, appPassword);
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
    if (exists.rowCount === 0) {
      await admin.query(`CREATE DATABASE ${database} OWNER ${OWNER_ROLE}`);
    }
  } finally {
    await admin.end();
  }

  const adminUrlForTarget = new URL(adminUrl);
  adminUrlForTarget.pathname = `/${database}`;
  const db = new pg.Client({ connectionString: adminUrlForTarget.toString() });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query('DROP SCHEMA IF EXISTS app CASCADE');
    await db.query(`SET LOCAL ROLE ${OWNER_ROLE}`);
    for (const file of migrationFiles()) {
      await db.query(fs.readFileSync(file, 'utf8'));
    }
    await seed(db);
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await db.end();
  }
  return { database };
}

async function ensureRole(client: pg.Client, role: string, password: string | null): Promise<void> {
  const found = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  const verb = found.rowCount === 0 ? 'CREATE' : 'ALTER';
  const attrs =
    password === null
      ? 'NOLOGIN'
      : 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD ' +
        (await client.query('SELECT quote_literal($1) AS q', [password])).rows[0].q;
  await client.query(`${verb} ROLE ${role} ${attrs}`);
}

function migrationFiles(): string[] {
  const dir = path.join(projectRoot(), 'db', 'migrations');
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => path.join(dir, f));
}

async function seed(db: pg.Client): Promise<void> {
  for (const n of NONPROFITS) {
    await db.query('INSERT INTO app.nonprofits (id, name) VALUES ($1, $2)', [n.id, n.name]);
  }
  for (const s of STAFF) {
    await db.query(
      'INSERT INTO app.staff (id, nonprofit_id, display_name, role, active) VALUES ($1, $2, $3, $4, $5)',
      [s.id, s.nonprofitId, s.displayName, s.role, s.active],
    );
  }
  for (const p of PARTICIPANTS) {
    await db.query(
      'INSERT INTO app.participants (id, nonprofit_id, first_name, last_name, status) VALUES ($1, $2, $3, $4, $5)',
      [p.id, p.nonprofitId, p.firstName, p.lastName, p.status],
    );
  }
  for (const f of FUNDS) {
    await db.query(
      // Fixed timestamp keeps the seed byte-for-byte deterministic across resets.
      "INSERT INTO app.funds (id, nonprofit_id, name, allocation_cents, updated_at) VALUES ($1, $2, $3, $4, '2026-01-01T00:00:00Z')",
      [f.id, f.nonprofitId, f.name, f.allocationCents],
    );
  }
}
