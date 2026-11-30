import { randomUUID } from 'node:crypto';
import { callTool, connectAs, type ConnectedClient } from './mcp-client.js';

/**
 * Reproducible MCP client demonstration (no language model involved).
 * Starts three stdio servers, one per fixture identity, against the same database:
 *   discover tools -> create request (case worker) -> approve (program manager)
 *   -> record payment (finance) -> final funding summary.
 * Run against a freshly reset database to reproduce the business-case example:
 *   $300 against the $10,000 fund => $300 paid, $0 committed, $9,700 available.
 */

const FUND_ID = 'fund_cb_emergency';
const PARTICIPANT_QUERY = 'Alex';

interface Money {
  amount: string;
}
interface FundSummary {
  name: string;
  allocation: Money;
  committed: Money;
  paid: Money;
  available: Money;
  pending: Money;
}

function step(title: string): void {
  process.stdout.write(`\n=== ${title} ===\n`);
}

function show(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function must<T>(client: ConnectedClient, tool: string, args: Record<string, unknown> = {}): Promise<T> {
  const outcome = await callTool<T>(client.client, tool, args);
  if (!outcome.ok) throw new Error(`${tool} failed: ${JSON.stringify(outcome.error)}`);
  return outcome.data;
}

function fundLine(f: FundSummary): string {
  return `${f.name}: allocation $${f.allocation.amount} | committed $${f.committed.amount} | paid $${f.paid.amount} | available $${f.available.amount}`;
}

const quiet = { LOG_LEVEL: process.env.MCP_SERVER_LOG_LEVEL ?? 'warn' };
const caseWorker = await connectAs('staff_cb_caseworker', quiet);
const manager = await connectAs('staff_cb_manager', quiet);
const finance = await connectAs('staff_cb_finance', quiet);

try {
  step('1. Discover tools (as case worker)');
  const { tools } = await caseWorker.client.listTools();
  for (const t of tools) process.stdout.write(`- ${t.name}: ${t.title ?? ''}\n`);

  step('2. Identities resolved by the server');
  for (const c of [caseWorker, manager, finance]) {
    const me = await must<{ display_name: string; role: string; nonprofit: { name: string } }>(c, 'whoami');
    process.stdout.write(`- ${me.display_name} (${me.role}) @ ${me.nonprofit.name}\n`);
  }

  step('3. Look up participant and fund (as case worker)');
  const { participants } = await must<{ participants: Array<{ participant_id: string; first_name: string; last_name: string }> }>(
    caseWorker,
    'search_participants',
    { query: PARTICIPANT_QUERY },
  );
  const participant = participants[0];
  if (!participant) throw new Error(`No participant matching "${PARTICIPANT_QUERY}"; was the database reset?`);
  process.stdout.write(`participant: ${participant.first_name} ${participant.last_name} (${participant.participant_id})\n`);
  const before = await must<{ funds: FundSummary[] }>(caseWorker, 'get_funding_summary', { fund_id: FUND_ID });
  process.stdout.write(`before: ${fundLine(before.funds[0]!)}\n`);

  step('4. Create request for $300.00 rent (as case worker)');
  const created = await must<{ request: { request_id: string; status: string; amount: Money }; replayed: boolean }>(
    caseWorker,
    'create_assistance_request',
    {
      participant_id: participant.participant_id,
      fund_id: FUND_ID,
      category: 'RENT',
      purpose: 'November rent shortfall',
      amount: '300.00',
      idempotency_key: `demo-create-${randomUUID()}`,
    },
  );
  const requestId = created.request.request_id;
  process.stdout.write(`request ${requestId}: ${created.request.status} $${created.request.amount.amount}\n`);

  step('5. Approve request (as program manager)');
  const approved = await must<{ request: { status: string }; fund: FundSummary }>(manager, 'approve_request', {
    request_id: requestId,
    note: 'Verified lease and arrears notice',
  });
  process.stdout.write(`status: ${approved.request.status}\n${fundLine(approved.fund)}\n`);

  step('6. Record payment (as finance)');
  const paid = await must<{ request: { status: string }; payment: { reference: string; amount: Money }; fund: FundSummary }>(
    finance,
    'record_payment',
    { request_id: requestId, idempotency_key: `demo-pay-${randomUUID()}` },
  );
  process.stdout.write(`status: ${paid.request.status}, payment ${paid.payment.reference} $${paid.payment.amount.amount}\n`);

  step('7. Final request with history');
  show(await must(caseWorker, 'get_request', { request_id: requestId }));

  step('8. Final funding summary');
  const after = await must<{ funds: FundSummary[] }>(finance, 'get_funding_summary', { fund_id: FUND_ID });
  show(after.funds[0]);
  process.stdout.write(`\n${fundLine(after.funds[0]!)}\n`);
} finally {
  await Promise.all([caseWorker.close(), manager.close(), finance.close()]);
}
