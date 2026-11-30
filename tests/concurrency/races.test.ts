import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from '../../src/db/pool.js';
import { AppError } from '../../src/domain/errors.js';
import { getFundingSummary } from '../../src/services/funds.js';
import { recordPayment } from '../../src/services/payments.js';
import { approveRequest, createRequest, rejectRequest } from '../../src/services/requests.js';
import { clearActivity, connectAdmin, createTestPool, loadCast, requestInput, submit, type Cast } from '../helpers.js';

/**
 * REQ-BUD-03: competing approvals cannot overspend a fund.
 *
 * pg is asynchronous, so Promise.all over a pool with one connection per call
 * produces genuinely concurrent transactions in Postgres. Each scenario is
 * repeated for several rounds to make an unprotected implementation fail
 * reliably (verified by temporarily removing the FOR UPDATE lock).
 */

const ROUNDS = 5;

let pool: Pool;
let admin: pg.Client;
let cast: Cast;

beforeAll(async () => {
  pool = createTestPool(30);
  admin = await connectAdmin();
  cast = await loadCast(pool);
});
afterAll(async () => {
  await pool.end();
  await admin.end();
});
beforeEach(() => clearActivity(admin));

type Settled = { ok: true } | { ok: false; code: string };

async function settle(calls: Array<() => Promise<unknown>>): Promise<Settled[]> {
  const results = await Promise.allSettled(calls.map((c) => c()));
  return results.map((r) => {
    if (r.status === 'fulfilled') return { ok: true };
    if (r.reason instanceof AppError) return { ok: false, code: r.reason.code };
    throw r.reason;
  });
}

function tally(results: Settled[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of results) {
    const key = r.ok ? 'ok' : r.code;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

async function transportFund() {
  const { funds } = await getFundingSummary(pool, cast.finance, { fund_id: 'fund_cb_transport' });
  return funds[0]!;
}

describe('competing approvals', () => {
  it.each(Array.from({ length: ROUNDS }, (_, i) => i + 1))(
    '[REQ-BUD-03] round %i: 20 concurrent 60.00 approvals on a 500.00 fund -> exactly 8 succeed',
    async () => {
      await clearActivity(admin);
      const ids = await Promise.all(
        Array.from({ length: 20 }, () => submit(pool, cast.caseWorker, { fund_id: 'fund_cb_transport', amount: '60.00' })),
      );
      const results = await settle(ids.map((id) => () => approveRequest(pool, cast.manager, { request_id: id })));

      expect(tally(results)).toEqual({ ok: 8, INSUFFICIENT_FUNDS: 12 });
      const fund = await transportFund();
      expect(fund.committed.amount).toBe('480.00');
      expect(fund.available.amount).toBe('20.00');
      expect(fund.available.cents).toBeGreaterThanOrEqual(0);
    },
  );

  it('[REQ-BUD-03] the same request approved 10 times concurrently is approved once', async () => {
    const id = await submit(pool, cast.caseWorker, { fund_id: 'fund_cb_transport', amount: '100.00' });
    const results = await settle(Array.from({ length: 10 }, () => () => approveRequest(pool, cast.manager, { request_id: id })));
    expect(tally(results)).toEqual({ ok: 1, INVALID_TRANSITION: 9 });
    expect((await transportFund()).committed.amount).toBe('100.00');
    const { rows } = await admin.query("SELECT count(*)::int AS n FROM app.audit_events WHERE action = 'REQUEST_APPROVED'");
    expect(rows[0].n).toBe(1);
  });

  it.each(Array.from({ length: ROUNDS }, (_, i) => i + 1))(
    '[REQ-ST-01] round %i: concurrent approve vs reject of one request -> exactly one wins',
    async () => {
      const id = await submit(pool, cast.caseWorker, { fund_id: 'fund_cb_transport', amount: '10.00' });
      const results = await settle([
        () => approveRequest(pool, cast.manager, { request_id: id }),
        () => rejectRequest(pool, cast.manager, { request_id: id, reason: 'race' }),
        () => approveRequest(pool, cast.manager, { request_id: id }),
        () => rejectRequest(pool, cast.manager, { request_id: id, reason: 'race' }),
      ]);
      expect(tally(results)).toEqual({ ok: 1, INVALID_TRANSITION: 3 });
      const { rows } = await admin.query('SELECT status FROM app.assistance_requests WHERE id = $1', [id]);
      expect(['APPROVED', 'REJECTED']).toContain(rows[0].status);
    },
  );
});

describe('competing payments', () => {
  it('[REQ-PAY-01] 10 concurrent payments with different keys -> one payment row', async () => {
    const id = await submit(pool, cast.caseWorker, { fund_id: 'fund_cb_transport', amount: '75.00' });
    await approveRequest(pool, cast.manager, { request_id: id });
    const results = await settle(
      Array.from({ length: 10 }, (_, i) => () => recordPayment(pool, cast.finance, { request_id: id, idempotency_key: `race-pay-${i}-xx` })),
    );
    expect(tally(results)).toEqual({ ok: 1, INVALID_TRANSITION: 9 });
    const { rows } = await admin.query('SELECT count(*)::int AS n FROM app.payments');
    expect(rows[0].n).toBe(1);
    expect(await transportFund()).toMatchObject({ paid: { amount: '75.00' }, committed: { amount: '0.00' }, available: { amount: '425.00' } });
  });

  it('[REQ-IDEM-03] 5 concurrent retries with the same key -> one payment, the rest replay it', async () => {
    const id = await submit(pool, cast.caseWorker, { fund_id: 'fund_cb_transport', amount: '75.00' });
    await approveRequest(pool, cast.manager, { request_id: id });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => recordPayment(pool, cast.finance, { request_id: id, idempotency_key: 'same-key-race' })),
    );
    expect(new Set(results.map((r) => r.payment.payment_id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
  });

  it('[REQ-IDEM-01] 5 concurrent creates with the same key -> one request', async () => {
    const input = requestInput({ idempotency_key: 'same-create-race' });
    const results = await Promise.all(Array.from({ length: 5 }, () => createRequest(pool, cast.caseWorker, input)));
    expect(new Set(results.map((r) => r.request.request_id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
  });
});
