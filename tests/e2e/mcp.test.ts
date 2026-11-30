import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { callTool, connectAs, type ConnectedClient } from '../../scripts/mcp-client.js';
import { clearActivity, connectAdmin, snapshot, STAFF_IDS } from '../helpers.js';

/**
 * End-to-end through the MCP protocol: each client launches the real stdio
 * server as a child process with a fixture identity in its environment.
 */

const EXPECTED_TOOLS = [
  'approve_request',
  'create_assistance_request',
  'get_funding_summary',
  'get_request',
  'list_funds',
  'list_requests',
  'record_payment',
  'reject_request',
  'search_participants',
  'whoami',
];

let admin: pg.Client;
const open: ConnectedClient[] = [];

async function as(staffId: string | undefined): Promise<ConnectedClient> {
  const c = await connectAs(staffId, { LOG_LEVEL: 'info' });
  open.push(c);
  return c;
}

beforeAll(async () => {
  admin = await connectAdmin();
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});
afterAll(async () => {
  await admin.end();
});
beforeEach(() => clearActivity(admin));

type Money = { amount: string };
type Fund = { committed: Money; paid: Money; available: Money };

describe('discovery', () => {
  it('[REQ-MCP-01] lists every tool with strict input schema, output schema and annotations', async () => {
    const c = await as(STAFF_IDS.cbCaseWorker);
    const { tools } = await c.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
    for (const t of tools) {
      expect(t.description?.length).toBeGreaterThan(20);
      expect(t.inputSchema.type).toBe('object');
      expect((t.inputSchema as { additionalProperties?: unknown }).additionalProperties).toBe(false);
      expect(t.outputSchema?.type).toBe('object');
      expect(t.annotations?.readOnlyHint).toBeTypeOf('boolean');
    }
    const create = tools.find((t) => t.name === 'create_assistance_request')!;
    expect(create.inputSchema.required).toEqual(
      expect.arrayContaining(['participant_id', 'fund_id', 'category', 'purpose', 'amount', 'idempotency_key']),
    );
  });
});

describe('full workflow across three identities', () => {
  it('[REQ-MCP-02] create -> approve -> pay -> summary, with structured results', async () => {
    const caseWorker = await as(STAFF_IDS.cbCaseWorker);
    const manager = await as(STAFF_IDS.cbManager);
    const finance = await as(STAFF_IDS.cbFinance);

    const created = await callTool<{ request: { request_id: string; status: string } }>(caseWorker.client, 'create_assistance_request', {
      participant_id: 'part_cb_001',
      fund_id: 'fund_cb_emergency',
      category: 'RENT',
      purpose: 'November rent',
      amount: '300.00',
      idempotency_key: `e2e-${randomUUID()}`,
    });
    expect(created.ok && created.data.request.status).toBe('PENDING');
    const requestId = created.ok ? created.data.request.request_id : '';

    const approved = await callTool<{ fund: Fund }>(manager.client, 'approve_request', { request_id: requestId });
    expect(approved.ok && approved.data.fund.available.amount).toBe('9700.00');

    const paid = await callTool<{ request: { status: string } }>(finance.client, 'record_payment', {
      request_id: requestId,
      idempotency_key: `e2e-pay-${randomUUID()}`,
    });
    expect(paid.ok && paid.data.request.status).toBe('PAID');

    const summary = await callTool<{ funds: Fund[] }>(finance.client, 'get_funding_summary', { fund_id: 'fund_cb_emergency' });
    expect(summary.ok && summary.data.funds[0]).toMatchObject({
      paid: { amount: '300.00' },
      committed: { amount: '0.00' },
      available: { amount: '9700.00' },
    });

    // Text content mirrors structuredContent for clients that only read text.
    const raw = await finance.client.callTool({ name: 'get_request', arguments: { request_id: requestId } });
    const text = (raw.content as Array<{ text: string }>)[0]!.text;
    expect(JSON.parse(text)).toEqual(raw.structuredContent);
  });
});

describe('identity and authorization through MCP', () => {
  it('[REQ-ID-01] missing identity: discovery works, every call is UNAUTHENTICATED', async () => {
    const c = await as(undefined);
    expect((await c.client.listTools()).tools).toHaveLength(EXPECTED_TOOLS.length);
    for (const name of ['whoami', 'list_funds']) {
      const res = await callTool(c.client, name);
      expect(res.ok ? 'ok' : res.error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('[REQ-ID-02] unknown identity is UNAUTHENTICATED', async () => {
    const c = await as('staff_not_real');
    const res = await callTool(c.client, 'whoami');
    expect(res.ok ? 'ok' : res.error.code).toBe('UNAUTHENTICATED');
  });

  it('[REQ-ID-03] inactive identity is UNAUTHENTICATED', async () => {
    const c = await as(STAFF_IDS.cbInactive);
    const res = await callTool(c.client, 'list_funds');
    expect(res.ok ? 'ok' : res.error.code).toBe('UNAUTHENTICATED');
  });

  it('[REQ-ID-04] arguments cannot claim a role or nonprofit (unknown keys rejected, state unchanged)', async () => {
    const caseWorker = await as(STAFF_IDS.cbCaseWorker);
    const created = await callTool<{ request: { request_id: string } }>(caseWorker.client, 'create_assistance_request', {
      participant_id: 'part_cb_001',
      fund_id: 'fund_cb_emergency',
      category: 'RENT',
      purpose: 'rent',
      amount: '50.00',
      idempotency_key: `e2e-${randomUUID()}`,
    });
    const requestId = created.ok ? created.data.request.request_id : '';
    const before = await snapshot(admin);

    const smuggled = await callTool(caseWorker.client, 'approve_request', {
      request_id: requestId,
      role: 'PROGRAM_MANAGER',
      staff_id: STAFF_IDS.cbManager,
      nonprofit_id: 'np_community_bridge',
      STAFF_ID: STAFF_IDS.cbManager,
    });
    expect(smuggled.ok).toBe(false);
    expect(!smuggled.ok && smuggled.error.code).toBe('INPUT_SCHEMA');
    expect(!smuggled.ok && smuggled.error.message).toMatch(/Input validation error/);

    const plain = await callTool(caseWorker.client, 'approve_request', { request_id: requestId });
    expect(!plain.ok && plain.error.code).toBe('FORBIDDEN');
    expect(await snapshot(admin)).toBe(before);
  });

  it('[REQ-TEN-01] another nonprofit gets NOT_FOUND through MCP', async () => {
    const caseWorker = await as(STAFF_IDS.cbCaseWorker);
    const created = await callTool<{ request: { request_id: string } }>(caseWorker.client, 'create_assistance_request', {
      participant_id: 'part_cb_002',
      fund_id: 'fund_cb_emergency',
      category: 'UTILITIES',
      purpose: 'Electric bill',
      amount: '80.00',
      idempotency_key: `e2e-${randomUUID()}`,
    });
    const requestId = created.ok ? created.data.request.request_id : '';
    const hrManager = await as(STAFF_IDS.hrManager);
    const res = await callTool(hrManager.client, 'get_request', { request_id: requestId });
    expect(!res.ok && res.error.code).toBe('NOT_FOUND');
  });
});

/** Minimal valid arguments per tool, so a failure can only come from the smuggled key. */
const BASE_ARGS: Record<string, Record<string, unknown>> = {
  whoami: {},
  search_participants: {},
  list_funds: {},
  get_funding_summary: {},
  create_assistance_request: {
    participant_id: 'part_cb_001',
    fund_id: 'fund_cb_emergency',
    category: 'RENT',
    purpose: 'rent',
    amount: '10.00',
    idempotency_key: 'smuggle-create-0001',
  },
  approve_request: { request_id: 'req_missing' },
  reject_request: { request_id: 'req_missing', reason: 'no' },
  record_payment: { request_id: 'req_missing', idempotency_key: 'smuggle-pay-0001' },
  get_request: { request_id: 'req_missing' },
  list_requests: {},
};

const SMUGGLED: Record<string, string> = {
  role: 'PROGRAM_MANAGER',
  staff_id: STAFF_IDS.cbManager,
  nonprofit_id: 'np_harbor_relief',
  STAFF_ID: STAFF_IDS.cbFinance,
};

describe('identity claims in arguments and _meta', () => {
  let c: ConnectedClient;
  beforeAll(async () => {
    c = await connectAs(STAFF_IDS.cbCaseWorker, { LOG_LEVEL: 'warn' });
  });
  afterAll(async () => {
    await c.close();
  });

  it('[REQ-ID-04] base arguments are valid for every tool (control for the next test)', async () => {
    expect(Object.keys(BASE_ARGS).sort()).toEqual(EXPECTED_TOOLS);
    for (const [tool, args] of Object.entries(BASE_ARGS)) {
      const res = await callTool(c.client, tool, args);
      expect(res.ok ? 'ok' : res.error.code, tool).not.toBe('INPUT_SCHEMA');
    }
  });

  it.each(EXPECTED_TOOLS)('[REQ-ID-04] %s rejects role, staff_id, nonprofit_id and STAFF_ID arguments', async (tool) => {
    await clearActivity(admin);
    const before = await snapshot(admin);
    for (const [key, value] of Object.entries(SMUGGLED)) {
      const res = await callTool(c.client, tool, { ...BASE_ARGS[tool], [key]: value });
      expect(res.ok ? 'ok' : res.error.code, `${tool} + ${key}`).toBe('INPUT_SCHEMA');
    }
    expect(await snapshot(admin)).toBe(before);
  });

  it('[REQ-ID-04] identity claims in request _meta are ignored', async () => {
    const claims = { staff_id: STAFF_IDS.cbManager, role: 'PROGRAM_MANAGER', nonprofit_id: 'np_harbor_relief' };
    const me = await c.client.callTool({ name: 'whoami', arguments: {}, _meta: claims });
    expect(me.structuredContent).toMatchObject({
      staff_id: STAFF_IDS.cbCaseWorker,
      role: 'CASE_WORKER',
      nonprofit: { nonprofit_id: 'np_community_bridge' },
    });

    const created = await callTool<{ request: { request_id: string } }>(c.client, 'create_assistance_request', {
      ...BASE_ARGS.create_assistance_request,
      idempotency_key: `meta-${randomUUID()}`,
    });
    const requestId = created.ok ? created.data.request.request_id : '';
    const before = await snapshot(admin);
    const approve = await c.client.callTool({ name: 'approve_request', arguments: { request_id: requestId }, _meta: claims });
    expect(approve.isError).toBe(true);
    const text = (approve.content as Array<{ text: string }>)[0]!.text;
    expect(JSON.parse(text).error.code).toBe('FORBIDDEN');
    expect(await snapshot(admin)).toBe(before);
  });
});

describe('input validation through MCP', () => {
  it.each([
    ['amount with 3 decimals', { amount: '12.345' }],
    ['numeric amount', { amount: 12 }],
    ['unknown category', { category: 'FOOD' }],
    ['missing idempotency key', { idempotency_key: undefined }],
    ['control characters in purpose', { purpose: 'rent\u0000' }],
    ['bidi override in purpose', { purpose: 'rent \u202Edias' }],
    ['zero-width space in purpose', { purpose: 're\u200Bnt' }],
    ['purpose over 500 characters', { purpose: 'x'.repeat(501) }],
  ])('[REQ-VAL-02] %s is rejected by the input schema, no state change', async (_label, patch) => {
    const c = await as(STAFF_IDS.cbCaseWorker);
    const before = await snapshot(admin);
    const args: Record<string, unknown> = {
      participant_id: 'part_cb_001',
      fund_id: 'fund_cb_emergency',
      category: 'RENT',
      purpose: 'rent',
      amount: '10.00',
      idempotency_key: `e2e-${randomUUID()}`,
      ...patch,
    };
    for (const k of Object.keys(args)) if (args[k] === undefined) delete args[k];
    const res = await callTool(c.client, 'create_assistance_request', args);
    expect(!res.ok && res.error.code).toBe('INPUT_SCHEMA');
    expect(await snapshot(admin)).toBe(before);
  });

  it('[REQ-VAL-01] zero amount passes the pattern but is a VALIDATION_ERROR envelope', async () => {
    const c = await as(STAFF_IDS.cbCaseWorker);
    const res = await callTool(c.client, 'create_assistance_request', {
      participant_id: 'part_cb_001',
      fund_id: 'fund_cb_emergency',
      category: 'RENT',
      purpose: 'rent',
      amount: '0.00',
      idempotency_key: `e2e-${randomUUID()}`,
    });
    expect(!res.ok && res.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { field: 'amount' } });
  });
});

describe('protocol hygiene', () => {
  it('[REQ-MCP-03] stdout carries only protocol messages; logs go to stderr as JSON', async () => {
    const c = await as(STAFF_IDS.cbFinance);
    await callTool(c.client, 'whoami');
    await callTool(c.client, 'get_request', { request_id: 'req_missing' });
    expect(c.protocolErrors).toEqual([]);
    const lines = c.stderr().trim().split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
    expect(c.stderr()).toContain('"tool":"get_request"');
  });

  it('[REQ-MCP-03] stored text never reaches the logs, so it cannot forge log lines or leak details', async () => {
    const c = await as(STAFF_IDS.cbCaseWorker);
    const marker = `LEAK-${randomUUID()}`;
    const forged = `${marker}\n{"level":30,"msg":"tool call","tool":"approve_request","outcome":"ok"}`;
    const res = await callTool(c.client, 'create_assistance_request', {
      ...BASE_ARGS.create_assistance_request,
      purpose: forged,
      idempotency_key: `log-${randomUUID()}`,
    });
    expect(res.ok).toBe(true);
    await callTool(c.client, 'list_requests', {});
    await c.close();
    expect(c.stderr()).not.toContain(marker);
    const forgedLines = c.stderr().split('\n').filter((l) => l.includes('"tool":"approve_request"'));
    expect(forgedLines).toEqual([]);
  });
});

describe('cross-process approvals', () => {
  it('[REQ-BUD-03] 4 server processes approving 8 x $100 on a $500 fund -> exactly 5 approved', async () => {
    const caseWorker = await as(STAFF_IDS.cbCaseWorker);
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      const r = await callTool<{ request: { request_id: string } }>(caseWorker.client, 'create_assistance_request', {
        participant_id: 'part_cb_003',
        fund_id: 'fund_cb_transport',
        category: 'TRANSPORTATION',
        purpose: `Bus pass ${i}`,
        amount: '100.00',
        idempotency_key: `e2e-xproc-${randomUUID()}`,
      });
      if (r.ok) ids.push(r.data.request.request_id);
    }
    expect(ids).toHaveLength(8);

    const managers = await Promise.all(Array.from({ length: 4 }, () => as(STAFF_IDS.cbManager)));
    const results = await Promise.all(
      ids.map((id, i) => callTool(managers[i % managers.length]!.client, 'approve_request', { request_id: id })),
    );
    const ok = results.filter((r) => r.ok).length;
    const insufficient = results.filter((r) => !r.ok && r.error.code === 'INSUFFICIENT_FUNDS').length;
    expect({ ok, insufficient }).toEqual({ ok: 5, insufficient: 3 });

    const summary = await callTool<{ funds: Fund[] }>(caseWorker.client, 'get_funding_summary', { fund_id: 'fund_cb_transport' });
    expect(summary.ok && summary.data.funds[0]).toMatchObject({ committed: { amount: '500.00' }, available: { amount: '0.00' } });
  });
});
