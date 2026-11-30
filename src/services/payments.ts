import { randomUUID } from 'node:crypto';
import { withTenant, type DbClient, type Pool } from '../db/pool.js';
import { AppError } from '../domain/errors.js';
import { authorize, type Actor } from '../domain/permissions.js';
import { invalidTransition, type RequestStatus } from '../domain/stateMachine.js';
import { requireFundSummary, type FundSummary } from './funds.js';
import { insertAuditEvent, loadRequestView, requestNotFound, type PaymentView, type RequestView } from './requests.js';

export interface RecordPaymentInput {
  request_id: string;
  idempotency_key: string;
}

export interface RecordPaymentResult {
  request: RequestView;
  payment: PaymentView;
  fund: FundSummary;
  /** True when this call matched an earlier payment with the same idempotency_key. */
  replayed: boolean;
}

/**
 * REQ-PAY-01 / REQ-BUD-04: records a simulated payment for the full approved
 * amount. APPROVED -> PAID moves the amount from committed to paid; available
 * is unchanged (it was already reduced at approval).
 *
 * The amount is never an input: it is copied from the request row, so a
 * payment cannot differ from what was approved.
 *
 * REQ-IDEM-03: a retry with the same idempotency_key returns the original
 * payment. Any other second payment is INVALID_TRANSITION (already PAID);
 * UNIQUE(request_id) on payments is the database backstop.
 */
export async function recordPayment(pool: Pool, actor: Actor, input: RecordPaymentInput): Promise<RecordPaymentResult> {
  authorize(actor, 'payment:record');
  return withTenant(pool, actor.nonprofitId, async (client) => {
    const replay = await findPaymentByKey(client, actor, input);
    if (replay) return replay;

    // Status-guarded update: concurrent payments of one request serialise on
    // the row lock; the loser re-evaluates the WHERE clause and matches 0 rows.
    const updated = await client.query<{ amount_cents: number; fund_id: string }>(
      `UPDATE app.assistance_requests
          SET status = 'PAID', paid_at = now()
        WHERE nonprofit_id = $1 AND id = $2 AND status = 'APPROVED'
        RETURNING amount_cents, fund_id`,
      [actor.nonprofitId, input.request_id],
    );
    const row = updated.rows[0];
    if (!row) {
      // Lost a race against our own retry with the same key? Then replay it.
      const raced = await findPaymentByKey(client, actor, input);
      if (raced) return raced;
      const { rows } = await client.query<{ status: RequestStatus }>(
        'SELECT status FROM app.assistance_requests WHERE nonprofit_id = $1 AND id = $2',
        [actor.nonprofitId, input.request_id],
      );
      const current = rows[0];
      if (!current) throw requestNotFound(input.request_id);
      throw invalidTransition(input.request_id, current.status, 'PAID');
    }

    const paymentId = `pay_${randomUUID()}`;
    const reference = `SIM-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`;
    await client.query(
      `INSERT INTO app.payments
         (id, nonprofit_id, request_id, amount_cents, reference, recorded_by, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [paymentId, actor.nonprofitId, input.request_id, row.amount_cents, reference, actor.staffId, input.idempotency_key],
    );
    await insertAuditEvent(client, {
      nonprofitId: actor.nonprofitId,
      requestId: input.request_id,
      actorStaffId: actor.staffId,
      action: 'PAYMENT_RECORDED',
      from: 'APPROVED',
      to: 'PAID',
      amountCents: row.amount_cents,
      note: reference,
    });
    return buildResult(client, actor, input.request_id, row.fund_id, false);
  });
}

async function findPaymentByKey(
  client: DbClient,
  actor: Actor,
  input: RecordPaymentInput,
): Promise<RecordPaymentResult | undefined> {
  const { rows } = await client.query<{ request_id: string }>(
    `SELECT p.request_id FROM app.payments p
      WHERE p.nonprofit_id = $1 AND p.recorded_by = $2 AND p.idempotency_key = $3`,
    [actor.nonprofitId, actor.staffId, input.idempotency_key],
  );
  const existing = rows[0];
  if (!existing) return undefined;
  if (existing.request_id !== input.request_id) {
    throw new AppError(
      'IDEMPOTENCY_CONFLICT',
      'This idempotency_key was already used for a payment on a different request.',
      { idempotency_key: input.idempotency_key, existing_request_id: existing.request_id },
    );
  }
  const fund = await client.query<{ fund_id: string }>(
    'SELECT fund_id FROM app.assistance_requests WHERE nonprofit_id = $1 AND id = $2',
    [actor.nonprofitId, input.request_id],
  );
  const fundId = fund.rows[0]?.fund_id;
  if (!fundId) throw requestNotFound(input.request_id);
  return buildResult(client, actor, input.request_id, fundId, true);
}

async function buildResult(
  client: DbClient,
  actor: Actor,
  requestId: string,
  fundId: string,
  replayed: boolean,
): Promise<RecordPaymentResult> {
  const request = await loadRequestView(client, actor.nonprofitId, requestId);
  if (!request.payment) throw new AppError('INTERNAL', 'Payment record missing after recording.');
  return {
    request,
    payment: request.payment,
    fund: await requireFundSummary(client, actor.nonprofitId, fundId),
    replayed,
  };
}
