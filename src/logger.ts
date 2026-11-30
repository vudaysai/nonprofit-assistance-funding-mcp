import pino from 'pino';

export type Logger = pino.Logger;

/**
 * REQ-MCP-03: application logs go to stderr (fd 2) only. stdout carries
 * nothing but MCP JSON-RPC messages for the stdio transport.
 */
export function createLogger(level: string): Logger {
  return pino(
    { level, base: { service: 'nonprofit-assistance-funding-mcp' } },
    pino.destination({ fd: 2, sync: true }),
  );
}
