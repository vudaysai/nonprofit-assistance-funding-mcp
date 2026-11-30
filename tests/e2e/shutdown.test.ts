import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { serverCommand } from '../../scripts/mcp-client.js';
import { projectRoot } from '../../src/config.js';
import { clearActivity, connectAdmin, STAFF_IDS } from '../helpers.js';

/**
 * Shutdown with calls still in progress: a client writes its requests and
 * closes stdin straight away, as `printf … | server` does. Raw JSON-RPC over a
 * child process, because the SDK client keeps stdin open until it has replies.
 */

interface RpcReply {
  id?: number;
  result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
  error?: unknown;
}

async function sendThenCloseStdin(staffId: string, messages: object[]): Promise<{ code: number | null; replies: RpcReply[] }> {
  const { command, args } = serverCommand();
  const child = spawn(command, args, {
    cwd: projectRoot(),
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      DATABASE_URL: process.env.DATABASE_URL ?? '',
      STAFF_ID: staffId,
      LOG_LEVEL: 'warn',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr.resume();
  child.stdin.end(messages.map((m) => JSON.stringify(m)).join('\n') + '\n');

  const code = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('server did not exit within 20 s of stdin closing'));
    }, 20_000);
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });
  // Every stdout line must be a JSON-RPC message (REQ-MCP-03 still holds during shutdown).
  const replies = stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as RpcReply);
  return { code, replies };
}

const initialize = [
  {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'shutdown-test', version: '0' } },
  },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
];

function toolCall(id: number, name: string, args: Record<string, unknown>) {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } };
}

let admin: pg.Client;

beforeAll(async () => {
  admin = await connectAdmin();
});
beforeEach(async () => {
  await clearActivity(admin);
});
afterAll(async () => {
  await admin.end();
});

describe('shutdown with calls in progress', () => {
  it('[REQ-MCP-04] a create and a whoami sent just before stdin closes are both answered, and the reply matches the database', async () => {
    const key = `shutdown-${randomUUID()}`;
    const { code, replies } = await sendThenCloseStdin(STAFF_IDS.cbCaseWorker, [
      ...initialize,
      toolCall(2, 'create_assistance_request', {
        participant_id: 'part_cb_001',
        fund_id: 'fund_cb_emergency',
        category: 'RENT',
        purpose: 'Rent shortfall',
        amount: '300.00',
        idempotency_key: key,
      }),
      toolCall(3, 'whoami', {}),
    ]);

    expect(code).toBe(0);
    const created = replies.find((r) => r.id === 2);
    const whoami = replies.find((r) => r.id === 3);
    expect(created?.result?.isError).toBeUndefined();
    expect(whoami?.result?.structuredContent?.staff_id).toBe(STAFF_IDS.cbCaseWorker);

    const request = created?.result?.structuredContent?.request as { request_id: string; status: string } | undefined;
    expect(request?.status).toBe('PENDING');
    const { rows } = await admin.query<{ id: string }>(
      'SELECT id FROM app.assistance_requests WHERE idempotency_key = $1',
      [key],
    );
    expect(rows.map((r) => r.id)).toEqual([request?.request_id]);
  });
});
