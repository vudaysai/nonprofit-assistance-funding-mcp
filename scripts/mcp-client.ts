import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { DEFAULT_DATABASE_URL, projectRoot } from '../src/config.js';

/**
 * Launches the real stdio server as a child process acting as one fixture
 * identity. The identity is passed only through the child's environment,
 * exactly like an MCP client config entry would.
 */
export function serverCommand(): { command: string; args: string[] } {
  // Optional override, e.g. to drive the containerized server from the host:
  //   MCP_SERVER_COMMAND='["docker","compose","run","--rm","-i","-T","-e","STAFF_ID","app"]'
  const override = process.env.MCP_SERVER_COMMAND;
  if (override) {
    const parsed: unknown = JSON.parse(override);
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((p) => typeof p === 'string')) {
      throw new Error('MCP_SERVER_COMMAND must be a JSON array of strings');
    }
    const [command, ...args] = parsed as string[];
    return { command: command!, args };
  }
  const root = projectRoot();
  const compiled = path.join(root, 'dist', 'src', 'index.js');
  const runningCompiled = import.meta.url.endsWith('.js');
  if (runningCompiled && fs.existsSync(compiled)) return { command: process.execPath, args: [compiled] };
  return { command: process.execPath, args: ['--import', 'tsx', path.join(root, 'src', 'index.ts')] };
}

export interface ConnectedClient {
  client: Client;
  /** Transport-level errors, e.g. a non-JSON line on the server's stdout. */
  protocolErrors: Error[];
  stderr: () => string;
  close: () => Promise<void>;
}

export async function connectAs(staffId: string | undefined, extraEnv: Record<string, string> = {}): Promise<ConnectedClient> {
  const { command, args } = serverCommand();
  const env: Record<string, string> = {
    DATABASE_URL: process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
    LOG_LEVEL: process.env.MCP_SERVER_LOG_LEVEL ?? 'info',
    ...extraEnv,
  };
  if (staffId !== undefined) env.STAFF_ID = staffId;

  const transport = new StdioClientTransport({ command, args, env, cwd: projectRoot(), stderr: 'pipe' });
  let stderrText = '';
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderrText += chunk.toString('utf8');
  });
  const client = new Client({ name: 'assistance-funding-client', version: '0.1.0' });
  const protocolErrors: Error[] = [];
  client.onerror = (err) => protocolErrors.push(err);
  await client.connect(transport);
  return { client, protocolErrors, stderr: () => stderrText, close: () => client.close() };
}

export type ToolOutcome<T = Record<string, unknown>> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

/** Calls a tool and normalises success (structuredContent) and error (JSON envelope or SDK text). */
export async function callTool<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolOutcome<T>> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === 'text')?.text ?? '';
  if (result.isError) {
    try {
      const parsed = JSON.parse(text) as { error: { code: string; message: string; details?: Record<string, unknown> } };
      return { ok: false, error: parsed.error };
    } catch {
      // Input-schema failures are reported by the SDK as plain text.
      return { ok: false, error: { code: 'INPUT_SCHEMA', message: text } };
    }
  }
  return { ok: true, data: result.structuredContent as T };
}
