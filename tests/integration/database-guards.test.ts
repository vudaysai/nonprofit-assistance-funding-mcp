import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from '../../src/db/pool.js';
import { recordPayment } from '../../src/services/payments.js';
import { approveRequest } from '../../src/services/requests.js';
import { clearActivity, connectAdmin, createTestPool, loadCast, snapshot, submit, type Cast } from '../helpers.js';
import { TEST_DATABASE_URL } from '../test-env.js';

/**
 * Defence in depth: even if application code had a bug, the database itself
 * (connected as the runtime role app_runtime) refuses cross-tenant access, edits
 * to submitted requests, illegal transitions and duplicate payments.
 */

let pool: Pool;
let admin: pg.Client;
let cast: Cast;
let raw: pg.Client;

beforeAll(async () => {
  pool = createTestPool();
  admin = await connectAdmin();
  cast = await loadCast(pool);
});
afterAll(async () => {
  await pool.end();
  await admin.end();
});
beforeEach(async () => {
  await clearActivity(admin);
  raw = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await raw.connect();
  return async () => {
    await raw.end();
  };
});

async function asTenant(nonprofitId: string, sql: string, params: unknown[] = []): Promise<pg.QueryResult> {
  await raw.query('BEGIN');
  try {
    await raw.query("SELECT set_config('app.nonprofit_id', $1, true)", [nonprofitId]);
    const result = await raw.query(sql, params);
    await raw.query('COMMIT');
    return result;
  } catch (err) {
    await raw.query('ROLLBACK');
    throw err;
  }
}

async function pgError(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise;
  } catch (err) {
    return err as { code: string; message: string };
  }
  throw new Error('expected a database error');
}

describe('row-level security (runtime role)', () => {
  it('[REQ-TEN-03] without a tenant set, no rows are visible', async () => {
    const { rowCount } = await raw.query('SELECT * FROM app.participants');
    expect(rowCount).toBe(0);
  });

  it('[REQ-TEN-03] with a tenant set, only that nonprofit is visible', async () => {
    const { rows } = await asTenant('np_harbor_relief', 'SELECT DISTINCT nonprofit_id FROM app.participants');
    expect(rows).toEqual([{ nonprofit_id: 'np_harbor_relief' }]);
  });

  it('[REQ-TEN-03] inserting a row for another nonprofit violates RLS', async () => {
    const err = await pgError(
      asTenant(
        'np_community_bridge',
        `INSERT INTO app.assistance_requests (id, nonprofit_id, participant_id, fund_id, category, purpose, amount_cents, created_by, idempotency_key, request_hash)
         VALUES ('req_x', 'np_harbor_relief', 'part_hr_001', 'fund_hr_general', 'RENT', 'x', 100, 'staff_hr_caseworker', 'k-000001', 'h')`,
      ),
    );
    expect(err.code).toBe('42501');
  });

  it("[REQ-TEN-03] composite foreign keys reject another nonprofit's fund", async () => {
    const err = await pgError(
      asTenant(
        'np_community_bridge',
        `INSERT INTO app.assistance_requests (id, nonprofit_id, participant_id, fund_id, category, purpose, amount_cents, created_by, idempotency_key, request_hash)
         VALUES ('req_x', 'np_community_bridge', 'part_cb_001', 'fund_hr_general', 'RENT', 'x', 100, 'staff_cb_caseworker', 'k-000002', 'h')`,
      ),
    );
    expect(err.code).toBe('23503');
  });
});

describe('privileges of the runtime role', () => {
  it('[REQ-REQ-03] cannot edit amount, fund or purpose of a submitted request', async () => {
    const id = await submit(pool, cast.caseWorker);
    for (const set of ["amount_cents = 1", "fund_id = 'fund_cb_transport'", "purpose = 'changed'"]) {
      const err = await pgError(asTenant('np_community_bridge', `UPDATE app.assistance_requests SET ${set} WHERE id = $1`, [id]));
      expect(err.code).toBe('42501');
    }
  });

  it('[REQ-BUD-01] cannot change a fund allocation', async () => {
    const err = await pgError(asTenant('np_community_bridge', "UPDATE app.funds SET allocation_cents = 999999999 WHERE id = 'fund_cb_transport'"));
    expect(err.code).toBe('42501');
  });

  it('cannot delete audit history or requests', async () => {
    expect((await pgError(asTenant('np_community_bridge', 'DELETE FROM app.audit_events'))).code).toBe('42501');
    expect((await pgError(asTenant('np_community_bridge', 'DELETE FROM app.assistance_requests'))).code).toBe('42501');
  });

  it('[REQ-ST-01] an illegal status write is refused by the trigger', async () => {
    const id = await submit(pool, cast.caseWorker);
    const err = await pgError(
      asTenant('np_community_bridge', "UPDATE app.assistance_requests SET status = 'PAID', paid_at = now() WHERE id = $1", [id]),
    );
    expect(err.code).toBe('23514');
    expect(err.message).toMatch(/illegal status transition PENDING -> PAID/);
  });
});

describe('table owner is guarded too (trigger and constraints)', () => {
  it('[REQ-REQ-03] even the owner cannot edit a submitted amount', async () => {
    const id = await submit(pool, cast.caseWorker);
    const err = await pgError(admin.query('UPDATE app.assistance_requests SET amount_cents = 1 WHERE id = $1', [id]));
    expect(err.code).toBe('23514');
  });

  it('[REQ-PAY-01] a second payment row for one request violates UNIQUE(request_id)', async () => {
    const id = await submit(pool, cast.caseWorker);
    await approveRequest(pool, cast.manager, { request_id: id });
    await recordPayment(pool, cast.finance, { request_id: id, idempotency_key: 'db-guard-pay-1' });
    const err = await pgError(
      admin.query(
        `INSERT INTO app.payments (id, nonprofit_id, request_id, amount_cents, reference, recorded_by, idempotency_key)
         VALUES ('pay_dup', 'np_community_bridge', $1, 30000, 'SIM-DUP', 'staff_cb_finance', 'db-guard-pay-2')`,
        [id],
      ),
    );
    expect(err.code).toBe('23505');
  });
});

describe('setup / reset', () => {
  it('[REQ-OPS-01] reset is repeatable and restores the seed exactly', async () => {
    const { resetDatabase } = await import('../../src/db/reset.js');
    const { TEST_DATABASE_ADMIN_URL } = await import('../test-env.js');
    await submit(pool, cast.caseWorker);
    await resetDatabase(TEST_DATABASE_ADMIN_URL, TEST_DATABASE_URL);
    const first = await snapshot(admin);
    await resetDatabase(TEST_DATABASE_ADMIN_URL, TEST_DATABASE_URL);
    expect(await snapshot(admin)).toBe(first);
    const { rows } = await admin.query('SELECT count(*)::int AS n FROM app.assistance_requests');
    expect(rows[0].n).toBe(0);
  });
});
