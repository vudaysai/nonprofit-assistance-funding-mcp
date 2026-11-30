import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { expect } from 'vitest';
import { fixtureIdentityResolver } from '../src/auth/identity.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { AppError, type ErrorCode } from '../src/domain/errors.js';
import type { Actor } from '../src/domain/permissions.js';
import { createRequest, type CreateRequestInput } from '../src/services/requests.js';
import { TEST_DATABASE_ADMIN_URL, TEST_DATABASE_URL } from './test-env.js';

/** Runtime-role pool (app_runtime, RLS enforced), same as the server uses. */
export function createTestPool(max = 10): Pool {
  return createPool(TEST_DATABASE_URL, max);
}

/** Superuser connection to the test database: bypasses RLS, used for setup and state snapshots only. */
export async function connectAdmin(): Promise<pg.Client> {
  const url = new URL(TEST_DATABASE_ADMIN_URL);
  url.pathname = new URL(TEST_DATABASE_URL).pathname;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  return client;
}

/** Removes transactional data; seeded reference data is immutable to the runtime role. */
export async function clearActivity(admin: pg.Client): Promise<void> {
  await admin.query('TRUNCATE app.audit_events, app.payments, app.assistance_requests RESTART IDENTITY CASCADE');
}

/** Full serialised state of every table, for "invalid action leaves state unchanged" assertions. */
export async function snapshot(admin: pg.Client): Promise<string> {
  const tables = ['nonprofits', 'staff', 'participants', 'funds', 'assistance_requests', 'payments', 'audit_events'];
  const parts: string[] = [];
  for (const t of tables) {
    const { rows } = await admin.query(`SELECT to_jsonb(x) AS row FROM app.${t} x ORDER BY 1`);
    parts.push(`${t}:${JSON.stringify(rows.map((r) => r.row))}`);
  }
  return parts.join('\n');
}

export async function actorFor(pool: Pool, staffId: string): Promise<Actor> {
  return fixtureIdentityResolver(pool, staffId)();
}

export async function expectAppError(promise: Promise<unknown>, code: ErrorCode): Promise<AppError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe(code);
    return err as AppError;
  }
  throw new Error(`Expected AppError ${code}, but the call succeeded`);
}

/**
 * Asserts the call fails with `code` and that no table changed (REQ-VAL-02:
 * invalid or unauthorized actions leave business state unchanged).
 */
export async function expectRejectedWithoutChange(
  admin: pg.Client,
  call: () => Promise<unknown>,
  code: ErrorCode,
): Promise<AppError> {
  const before = await snapshot(admin);
  const err = await expectAppError(call(), code);
  expect(await snapshot(admin)).toBe(before);
  return err;
}

export function requestInput(overrides: Partial<CreateRequestInput> = {}): CreateRequestInput {
  return {
    participant_id: 'part_cb_001',
    fund_id: 'fund_cb_emergency',
    category: 'RENT',
    purpose: 'Rent shortfall',
    amount: '300.00',
    idempotency_key: `test-${randomUUID()}`,
    ...overrides,
  };
}

export async function submit(pool: Pool, caseWorker: Actor, overrides: Partial<CreateRequestInput> = {}): Promise<string> {
  const { request } = await createRequest(pool, caseWorker, requestInput(overrides));
  return request.request_id;
}

export const STAFF_IDS = {
  cbCaseWorker: 'staff_cb_caseworker',
  cbCaseWorker2: 'staff_cb_caseworker_2',
  cbManager: 'staff_cb_manager',
  cbFinance: 'staff_cb_finance',
  cbInactive: 'staff_cb_inactive',
  hrCaseWorker: 'staff_hr_caseworker',
  hrManager: 'staff_hr_manager',
  hrFinance: 'staff_hr_finance',
} as const;

export interface Cast {
  caseWorker: Actor;
  caseWorker2: Actor;
  manager: Actor;
  finance: Actor;
  hrCaseWorker: Actor;
  hrManager: Actor;
  hrFinance: Actor;
}

export async function loadCast(pool: Pool): Promise<Cast> {
  return {
    caseWorker: await actorFor(pool, STAFF_IDS.cbCaseWorker),
    caseWorker2: await actorFor(pool, STAFF_IDS.cbCaseWorker2),
    manager: await actorFor(pool, STAFF_IDS.cbManager),
    finance: await actorFor(pool, STAFF_IDS.cbFinance),
    hrCaseWorker: await actorFor(pool, STAFF_IDS.hrCaseWorker),
    hrManager: await actorFor(pool, STAFF_IDS.hrManager),
    hrFinance: await actorFor(pool, STAFF_IDS.hrFinance),
  };
}
