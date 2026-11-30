import { withTenant, type DbClient, type Pool } from '../db/pool.js';
import { AppError } from '../domain/errors.js';
import { money, type Money } from '../domain/money.js';
import { authorize, type Actor } from '../domain/permissions.js';

export interface FundSummary {
  fund_id: string;
  name: string;
  allocation: Money;
  /** Approved but not yet paid (reserved). */
  committed: Money;
  paid: Money;
  /** allocation - committed - paid. Never negative. */
  available: Money;
  /** Submitted but not reserved; informational only. */
  pending: Money;
  request_counts: { pending: number; approved: number; rejected: number; paid: number };
}

interface FundSummaryRow {
  id: string;
  name: string;
  allocation_cents: number;
  committed_cents: number;
  paid_cents: number;
  pending_cents: number;
  pending_count: number;
  approved_count: number;
  rejected_count: number;
  paid_count: number;
}

/**
 * REQ-BUD-01/04: balances are derived from request statuses, never stored,
 * so they cannot drift from the requests that produced them.
 *   committed = sum(APPROVED), paid = sum(PAID), available = allocation - committed - paid
 */
export async function queryFundSummaries(
  client: DbClient,
  nonprofitId: string,
  fundId?: string,
): Promise<FundSummary[]> {
  const { rows } = await client.query<FundSummaryRow>(
    `SELECT f.id, f.name, f.allocation_cents,
            COALESCE(SUM(r.amount_cents) FILTER (WHERE r.status = 'APPROVED'), 0)::bigint AS committed_cents,
            COALESCE(SUM(r.amount_cents) FILTER (WHERE r.status = 'PAID'), 0)::bigint     AS paid_cents,
            COALESCE(SUM(r.amount_cents) FILTER (WHERE r.status = 'PENDING'), 0)::bigint  AS pending_cents,
            COUNT(r.id) FILTER (WHERE r.status = 'PENDING')  AS pending_count,
            COUNT(r.id) FILTER (WHERE r.status = 'APPROVED') AS approved_count,
            COUNT(r.id) FILTER (WHERE r.status = 'REJECTED') AS rejected_count,
            COUNT(r.id) FILTER (WHERE r.status = 'PAID')     AS paid_count
       FROM app.funds f
       LEFT JOIN app.assistance_requests r
              ON r.nonprofit_id = f.nonprofit_id AND r.fund_id = f.id
      WHERE f.nonprofit_id = $1
        AND ($2::text IS NULL OR f.id = $2)
      GROUP BY f.id, f.name, f.allocation_cents
      ORDER BY f.name, f.id`,
    [nonprofitId, fundId ?? null],
  );
  return rows.map((r) => ({
    fund_id: r.id,
    name: r.name,
    allocation: money(r.allocation_cents),
    committed: money(r.committed_cents),
    paid: money(r.paid_cents),
    available: money(r.allocation_cents - r.committed_cents - r.paid_cents),
    pending: money(r.pending_cents),
    request_counts: {
      pending: r.pending_count,
      approved: r.approved_count,
      rejected: r.rejected_count,
      paid: r.paid_count,
    },
  }));
}

export async function requireFundSummary(client: DbClient, nonprofitId: string, fundId: string): Promise<FundSummary> {
  const [summary] = await queryFundSummaries(client, nonprofitId, fundId);
  if (!summary) throw new AppError('NOT_FOUND', `Fund ${fundId} was not found.`, { fund_id: fundId });
  return summary;
}

export interface FundingSummaryResult {
  funds: FundSummary[];
  totals: { allocation: Money; committed: Money; paid: Money; available: Money; pending: Money };
}

export async function getFundingSummary(
  pool: Pool,
  actor: Actor,
  input: { fund_id?: string | undefined },
): Promise<FundingSummaryResult> {
  authorize(actor, 'records:read');
  return withTenant(pool, actor.nonprofitId, async (client) => {
    const funds = input.fund_id
      ? [await requireFundSummary(client, actor.nonprofitId, input.fund_id)]
      : await queryFundSummaries(client, actor.nonprofitId);
    const sum = (pick: (f: FundSummary) => Money) => money(funds.reduce((acc, f) => acc + pick(f).cents, 0));
    return {
      funds,
      totals: {
        allocation: sum((f) => f.allocation),
        committed: sum((f) => f.committed),
        paid: sum((f) => f.paid),
        available: sum((f) => f.available),
        pending: sum((f) => f.pending),
      },
    };
  });
}

export interface FundListItem {
  fund_id: string;
  name: string;
  allocation: Money;
  available: Money;
}

export async function listFunds(pool: Pool, actor: Actor): Promise<{ funds: FundListItem[] }> {
  authorize(actor, 'records:read');
  return withTenant(pool, actor.nonprofitId, async (client) => {
    const summaries = await queryFundSummaries(client, actor.nonprofitId);
    return {
      funds: summaries.map((s) => ({
        fund_id: s.fund_id,
        name: s.name,
        allocation: s.allocation,
        available: s.available,
      })),
    };
  });
}
