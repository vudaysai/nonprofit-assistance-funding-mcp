import { createHash, randomUUID } from 'node:crypto';
import { withTenant, type DbClient, type Pool } from '../db/pool.js';
import { AppError } from '../domain/errors.js';
import { money, parseAmountToCents, type Money } from '../domain/money.js';
import { authorize, type Actor } from '../domain/permissions.js';
import { assertTransition, invalidTransition, type RequestStatus } from '../domain/stateMachine.js';
import { normalizeText } from '../domain/text.js';
import { requireFundSummary, type FundSummary } from './funds.js';

export const REQUEST_CATEGORIES = ['RENT', 'UTILITIES', 'TRANSPORTATION', 'OTHER'] as const;
export type RequestCategory = (typeof REQUEST_CATEGORIES)[number];

export interface PaymentView {
  payment_id: string;
  reference: string;
  amount: Money;
  recorded_by: string;
  recorded_at: string;
}

export interface RequestView {
  request_id: string;
  status: RequestStatus;
  participant: { participant_id: string; name: string };
  fund: { fund_id: string; name: string };
  category: RequestCategory;
  purpose: string;
  amount: Money;
  created_by: string;
  created_at: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  payment: PaymentView | null;
}

export interface HistoryEntry {
  action: 'REQUEST_CREATED' | 'REQUEST_APPROVED' | 'REQUEST_REJECTED' | 'PAYMENT_RECORDED';
  from_status: RequestStatus | null;
  to_status: RequestStatus;
  actor_staff_id: string;
  amount: Money;
  note: string | null;
  at: string;
}

interface RequestRow {
  id: string;
  seq: number;
  status: RequestStatus;
  participant_id: string;
  participant_name: string;
  fund_id: string;
  fund_name: string;
  category: RequestCategory;
  purpose: string;
  amount_cents: number;
  created_by: string;
  created_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  payment_id: string | null;
  payment_reference: string | null;
  payment_amount_cents: number | null;
  payment_recorded_by: string | null;
  payment_recorded_at: Date | null;
}

const REQUEST_SELECT = `
  SELECT r.id, r.seq, r.status, r.participant_id,
         p.first_name || ' ' || p.last_name AS participant_name,
         r.fund_id, f.name AS fund_name, r.category, r.purpose, r.amount_cents,
         r.created_by, r.created_at, r.decided_by, r.decided_at, r.decision_note,
         pay.id AS payment_id, pay.reference AS payment_reference, pay.amount_cents AS payment_amount_cents,
         pay.recorded_by AS payment_recorded_by, pay.recorded_at AS payment_recorded_at
    FROM app.assistance_requests r
    JOIN app.participants p ON p.nonprofit_id = r.nonprofit_id AND p.id = r.participant_id
    JOIN app.funds f        ON f.nonprofit_id = r.nonprofit_id AND f.id = r.fund_id
    LEFT JOIN app.payments pay ON pay.nonprofit_id = r.nonprofit_id AND pay.request_id = r.id`;

function toView(r: RequestRow): RequestView {
  return {
    request_id: r.id,
    status: r.status,
    participant: { participant_id: r.participant_id, name: r.participant_name },
    fund: { fund_id: r.fund_id, name: r.fund_name },
    category: r.category,
    purpose: r.purpose,
    amount: money(r.amount_cents),
    created_by: r.created_by,
    created_at: r.created_at.toISOString(),
    decided_by: r.decided_by,
    decided_at: r.decided_at?.toISOString() ?? null,
    decision_note: r.decision_note,
    payment:
      r.payment_id !== null &&
      r.payment_reference !== null &&
      r.payment_amount_cents !== null &&
      r.payment_recorded_by !== null &&
      r.payment_recorded_at !== null
        ? {
            payment_id: r.payment_id,
            reference: r.payment_reference,
            amount: money(r.payment_amount_cents),
            recorded_by: r.payment_recorded_by,
            recorded_at: r.payment_recorded_at.toISOString(),
          }
        : null,
  };
}

export async function loadRequestView(client: DbClient, nonprofitId: string, requestId: string): Promise<RequestView> {
  const { rows } = await client.query<RequestRow>(`${REQUEST_SELECT} WHERE r.nonprofit_id = $1 AND r.id = $2`, [
    nonprofitId,
    requestId,
  ]);
  const row = rows[0];
  // REQ-TEN-01: other nonprofits' requests are indistinguishable from missing ones.
  if (!row) throw requestNotFound(requestId);
  return toView(row);
}

export function requestNotFound(requestId: string): AppError {
  return new AppError('NOT_FOUND', `Request ${requestId} was not found.`, { request_id: requestId });
}

async function currentStatus(client: DbClient, nonprofitId: string, requestId: string): Promise<RequestStatus> {
  const { rows } = await client.query<{ status: RequestStatus }>(
    'SELECT status FROM app.assistance_requests WHERE nonprofit_id = $1 AND id = $2',
    [nonprofitId, requestId],
  );
  const row = rows[0];
  if (!row) throw requestNotFound(requestId);
  return row.status;
}

export async function insertAuditEvent(
  client: DbClient,
  e: {
    nonprofitId: string;
    requestId: string;
    actorStaffId: string;
    action: HistoryEntry['action'];
    from: RequestStatus | null;
    to: RequestStatus;
    amountCents: number;
    note?: string | null;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO app.audit_events
       (nonprofit_id, request_id, actor_staff_id, action, from_status, to_status, amount_cents, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [e.nonprofitId, e.requestId, e.actorStaffId, e.action, e.from, e.to, e.amountCents, e.note ?? null],
  );
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

export interface CreateRequestInput {
  participant_id: string;
  fund_id: string;
  category: RequestCategory;
  purpose: string;
  amount: string;
  idempotency_key: string;
}

export interface CreateRequestResult {
  request: RequestView;
  /** True when this call matched an earlier call with the same idempotency_key. */
  replayed: boolean;
}

/**
 * REQ-REQ-01: creates a PENDING request. Submission reserves no money.
 * REQ-IDEM-01/02: same idempotency_key + same inputs returns the original
 * request; same key + different inputs is IDEMPOTENCY_CONFLICT.
 */
export async function createRequest(pool: Pool, actor: Actor, input: CreateRequestInput): Promise<CreateRequestResult> {
  authorize(actor, 'request:create');
  const amountCents = parseAmountToCents(input.amount);
  const purpose = normalizeText('purpose', input.purpose, 500);
  const requestHash = createHash('sha256')
    .update(
      JSON.stringify({
        participant_id: input.participant_id,
        fund_id: input.fund_id,
        category: input.category,
        purpose,
        amount_cents: amountCents,
      }),
    )
    .digest('hex');

  return withTenant(pool, actor.nonprofitId, async (client) => {
    const replay = await findByIdempotencyKey(client, actor, input.idempotency_key, requestHash);
    if (replay) return replay;

    // REQ-REQ-02: participant and fund must exist within the caller's nonprofit.
    const participant = await client.query<{ status: string }>(
      'SELECT status FROM app.participants WHERE nonprofit_id = $1 AND id = $2',
      [actor.nonprofitId, input.participant_id],
    );
    const participantRow = participant.rows[0];
    if (!participantRow) {
      throw new AppError('NOT_FOUND', `Participant ${input.participant_id} was not found.`, {
        participant_id: input.participant_id,
      });
    }
    if (participantRow.status !== 'ACTIVE') {
      throw new AppError('PARTICIPANT_INACTIVE', `Participant ${input.participant_id} is not active.`, {
        participant_id: input.participant_id,
      });
    }
    const fund = await client.query('SELECT 1 FROM app.funds WHERE nonprofit_id = $1 AND id = $2', [
      actor.nonprofitId,
      input.fund_id,
    ]);
    if (fund.rowCount === 0) {
      throw new AppError('NOT_FOUND', `Fund ${input.fund_id} was not found.`, { fund_id: input.fund_id });
    }

    const requestId = `req_${randomUUID()}`;
    const inserted = await client.query(
      `INSERT INTO app.assistance_requests
         (id, nonprofit_id, participant_id, fund_id, category, purpose, amount_cents,
          created_by, idempotency_key, request_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (nonprofit_id, created_by, idempotency_key) DO NOTHING`,
      [
        requestId,
        actor.nonprofitId,
        input.participant_id,
        input.fund_id,
        input.category,
        purpose,
        amountCents,
        actor.staffId,
        input.idempotency_key,
        requestHash,
      ],
    );
    if (inserted.rowCount === 0) {
      // A concurrent call with the same key committed first; it is now visible.
      const raced = await findByIdempotencyKey(client, actor, input.idempotency_key, requestHash);
      if (raced) return raced;
      throw new AppError('INTERNAL', 'Idempotency key conflict could not be resolved.');
    }

    await insertAuditEvent(client, {
      nonprofitId: actor.nonprofitId,
      requestId,
      actorStaffId: actor.staffId,
      action: 'REQUEST_CREATED',
      from: null,
      to: 'PENDING',
      amountCents,
    });
    return { request: await loadRequestView(client, actor.nonprofitId, requestId), replayed: false };
  });
}

async function findByIdempotencyKey(
  client: DbClient,
  actor: Actor,
  key: string,
  requestHash: string,
): Promise<CreateRequestResult | undefined> {
  const { rows } = await client.query<{ id: string; request_hash: string }>(
    `SELECT id, request_hash FROM app.assistance_requests
      WHERE nonprofit_id = $1 AND created_by = $2 AND idempotency_key = $3`,
    [actor.nonprofitId, actor.staffId, key],
  );
  const existing = rows[0];
  if (!existing) return undefined;
  if (existing.request_hash !== requestHash) {
    throw new AppError(
      'IDEMPOTENCY_CONFLICT',
      'This idempotency_key was already used for a different request. Use a new key for a new request.',
      { idempotency_key: key, existing_request_id: existing.id },
    );
  }
  // Replays return the request's current state (it may have progressed since).
  return { request: await loadRequestView(client, actor.nonprofitId, existing.id), replayed: true };
}

// ---------------------------------------------------------------------------
// Approve / reject
// ---------------------------------------------------------------------------

export interface DecisionResult {
  request: RequestView;
  fund: FundSummary;
}

/**
 * REQ-BUD-01/02/03: approval reserves the full amount atomically.
 *
 * Concurrency: the fund row is locked (SELECT ... FOR UPDATE) before the
 * balance is computed, so competing approvals against the same fund are
 * serialised while other funds are unaffected. Under READ COMMITTED every
 * statement after the lock sees all previously committed approvals, so the
 * available balance cannot be stale. The status-guarded UPDATE additionally
 * guarantees a request is approved at most once.
 */
export async function approveRequest(
  pool: Pool,
  actor: Actor,
  input: { request_id: string; note?: string | undefined },
): Promise<DecisionResult> {
  authorize(actor, 'request:decide');
  const note = input.note === undefined ? null : normalizeText('note', input.note, 500);
  return withTenant(pool, actor.nonprofitId, async (client) => {
    const { rows } = await client.query<{ fund_id: string; amount_cents: number; status: RequestStatus }>(
      'SELECT fund_id, amount_cents, status FROM app.assistance_requests WHERE nonprofit_id = $1 AND id = $2',
      [actor.nonprofitId, input.request_id],
    );
    const req = rows[0];
    if (!req) throw requestNotFound(input.request_id);
    assertTransition(input.request_id, req.status, 'APPROVED');

    // Serialise approvals per fund.
    await client.query('SELECT 1 FROM app.funds WHERE nonprofit_id = $1 AND id = $2 FOR UPDATE', [
      actor.nonprofitId,
      req.fund_id,
    ]);

    // Re-check after acquiring the lock: a competing approval/rejection of this
    // same request may have committed while we waited.
    const statusAfterLock = await currentStatus(client, actor.nonprofitId, input.request_id);
    assertTransition(input.request_id, statusAfterLock, 'APPROVED');

    const before = await requireFundSummary(client, actor.nonprofitId, req.fund_id);
    if (before.available.cents < req.amount_cents) {
      throw new AppError(
        'INSUFFICIENT_FUNDS',
        `Fund ${req.fund_id} has ${before.available.amount} available; request needs ${money(req.amount_cents).amount}.`,
        {
          fund_id: req.fund_id,
          requested: money(req.amount_cents),
          available: before.available,
        },
      );
    }

    const updated = await client.query(
      `UPDATE app.assistance_requests
          SET status = 'APPROVED', decided_by = $3, decided_at = now(), decision_note = $4
        WHERE nonprofit_id = $1 AND id = $2 AND status = 'PENDING'`,
      [actor.nonprofitId, input.request_id, actor.staffId, note],
    );
    if (updated.rowCount !== 1) {
      throw invalidTransition(input.request_id, await currentStatus(client, actor.nonprofitId, input.request_id), 'APPROVED');
    }

    await insertAuditEvent(client, {
      nonprofitId: actor.nonprofitId,
      requestId: input.request_id,
      actorStaffId: actor.staffId,
      action: 'REQUEST_APPROVED',
      from: 'PENDING',
      to: 'APPROVED',
      amountCents: req.amount_cents,
      note: note,
    });

    return {
      request: await loadRequestView(client, actor.nonprofitId, input.request_id),
      fund: await requireFundSummary(client, actor.nonprofitId, req.fund_id),
    };
  });
}

/** REQ-ST-02: rejecting a PENDING request records the reason and leaves funding unchanged. */
export async function rejectRequest(
  pool: Pool,
  actor: Actor,
  input: { request_id: string; reason: string },
): Promise<DecisionResult> {
  authorize(actor, 'request:decide');
  const reason = normalizeText('reason', input.reason, 500);
  return withTenant(pool, actor.nonprofitId, async (client) => {
    const updated = await client.query<{ fund_id: string; amount_cents: number }>(
      `UPDATE app.assistance_requests
          SET status = 'REJECTED', decided_by = $3, decided_at = now(), decision_note = $4
        WHERE nonprofit_id = $1 AND id = $2 AND status = 'PENDING'
        RETURNING fund_id, amount_cents`,
      [actor.nonprofitId, input.request_id, actor.staffId, reason],
    );
    const row = updated.rows[0];
    if (!row) {
      throw invalidTransition(input.request_id, await currentStatus(client, actor.nonprofitId, input.request_id), 'REJECTED');
    }
    await insertAuditEvent(client, {
      nonprofitId: actor.nonprofitId,
      requestId: input.request_id,
      actorStaffId: actor.staffId,
      action: 'REQUEST_REJECTED',
      from: 'PENDING',
      to: 'REJECTED',
      amountCents: row.amount_cents,
      note: reason,
    });
    return {
      request: await loadRequestView(client, actor.nonprofitId, input.request_id),
      fund: await requireFundSummary(client, actor.nonprofitId, row.fund_id),
    };
  });
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export async function getRequest(
  pool: Pool,
  actor: Actor,
  input: { request_id: string },
): Promise<{ request: RequestView; history: HistoryEntry[] }> {
  authorize(actor, 'records:read');
  return withTenant(pool, actor.nonprofitId, async (client) => {
    const request = await loadRequestView(client, actor.nonprofitId, input.request_id);
    const { rows } = await client.query<{
      action: HistoryEntry['action'];
      from_status: RequestStatus | null;
      to_status: RequestStatus;
      actor_staff_id: string;
      amount_cents: number;
      note: string | null;
      created_at: Date;
    }>(
      `SELECT action, from_status, to_status, actor_staff_id, amount_cents, note, created_at
         FROM app.audit_events WHERE nonprofit_id = $1 AND request_id = $2 ORDER BY id`,
      [actor.nonprofitId, input.request_id],
    );
    return {
      request,
      history: rows.map((h) => ({
        action: h.action,
        from_status: h.from_status,
        to_status: h.to_status,
        actor_staff_id: h.actor_staff_id,
        amount: money(h.amount_cents),
        note: h.note,
        at: h.created_at.toISOString(),
      })),
    };
  });
}

export interface ListRequestsInput {
  status?: RequestStatus | undefined;
  fund_id?: string | undefined;
  participant_id?: string | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}

/** Newest first, keyset-paginated on the monotonic seq column. */
export async function listRequests(
  pool: Pool,
  actor: Actor,
  input: ListRequestsInput,
): Promise<{ requests: RequestView[]; next_cursor: string | null }> {
  authorize(actor, 'records:read');
  const limit = input.limit ?? 50;
  const beforeSeq = input.cursor === undefined ? null : decodeCursor(input.cursor);
  return withTenant(pool, actor.nonprofitId, async (client) => {
    const { rows } = await client.query<RequestRow>(
      `${REQUEST_SELECT}
        WHERE r.nonprofit_id = $1
          AND ($2::text IS NULL OR r.status = $2)
          AND ($3::text IS NULL OR r.fund_id = $3)
          AND ($4::text IS NULL OR r.participant_id = $4)
          AND ($5::bigint IS NULL OR r.seq < $5)
        ORDER BY r.seq DESC
        LIMIT $6`,
      [
        actor.nonprofitId,
        input.status ?? null,
        input.fund_id ?? null,
        input.participant_id ?? null,
        beforeSeq,
        limit + 1,
      ],
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      requests: page.map(toView),
      next_cursor: rows.length > limit && last ? encodeCursor(last.seq) : null,
    };
  });
}

function encodeCursor(seq: number): string {
  return Buffer.from(JSON.stringify({ seq }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): number {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'seq' in parsed &&
      typeof parsed.seq === 'number' &&
      Number.isSafeInteger(parsed.seq) &&
      parsed.seq > 0
    ) {
      return parsed.seq;
    }
  } catch {
    // fall through
  }
  throw new AppError('VALIDATION_ERROR', 'cursor is invalid; pass next_cursor from a previous response.', {
    field: 'cursor',
  });
}
