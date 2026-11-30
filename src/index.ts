import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { fixtureIdentityResolver } from './auth/identity.js';
import { loadServerConfig } from './config.js';
import { createPool, type Pool } from './db/pool.js';
import { createLogger, type Logger } from './logger.js';
import { trackPendingRequests } from './mcp/drain.js';
import { createMcpServer } from './mcp/server.js';

/** [REQ-MCP-04] Longest time shutdown waits for calls already in progress. */
const SHUTDOWN_GRACE_MS = 10_000;

/** stdio entry point. Normal startup never creates or seeds data (see db:reset). */
async function main(): Promise<void> {
  const config = loadServerConfig();
  const logger = createLogger(config.logLevel);
  const pool = createPool(config.databaseUrl);
  pool.on('error', (err) => logger.error({ err }, 'idle database client error'));

  if (!(await databaseReady(pool, logger))) {
    await pool.end();
    process.exit(1);
  }

  const resolveActor = fixtureIdentityResolver(pool, config.staffId);
  if (!config.staffId) {
    logger.warn('STAFF_ID is not set: every tool call will be rejected with UNAUTHENTICATED');
  } else {
    await resolveActor().then(
      (actor) => logger.info({ staff_id: actor.staffId, role: actor.role, nonprofit_id: actor.nonprofitId }, 'acting as'),
      (err: Error) => logger.warn({ staff_id: config.staffId, reason: err.message }, 'configured identity is not usable'),
    );
  }

  const server = createMcpServer({ pool, resolveActor }, logger);
  const transport = new StdioServerTransport();

  await server.connect(transport);
  const pending = trackPendingRequests(transport);

  // [REQ-MCP-04] Finish calls already in progress and write their replies
  // before closing; a hung call cannot hold the process open past the limit.
  let closing = false;
  const shutdown = async (reason: string) => {
    if (closing) return;
    closing = true;
    logger.info({ reason }, 'shutting down');
    if (!(await pending.idle(SHUTDOWN_GRACE_MS))) {
      logger.warn({ grace_ms: SHUTDOWN_GRACE_MS }, 'calls still in progress at shutdown limit; exiting anyway');
    }
    await server.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    await new Promise<void>((resolve) => process.stdout.write('', () => resolve()));
    process.exit(0);
  };
  process.stdin.on('end', () => void shutdown('stdin closed'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  logger.info('MCP server ready on stdio');
}

async function databaseReady(pool: Pool, logger: Logger): Promise<boolean> {
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      const { rows } = await pool.query<{ ready: boolean }>(
        "SELECT to_regprocedure('app.resolve_staff(text)') IS NOT NULL AS ready",
      );
      if (rows[0]?.ready) return true;
      logger.error('Database is not initialised. Run `make reset` (Docker) or `npm run db:reset` (host) first.');
      return false;
    } catch (err) {
      logger.warn({ attempt, reason: (err as Error).message }, 'database not reachable yet');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  logger.error('Database unreachable; check DATABASE_URL.');
  return false;
}

main().catch((err: unknown) => {
  // Logger may not exist yet; write to stderr only (never stdout).
  process.stderr.write(`fatal: ${(err as Error)?.stack ?? String(err)}\n`);
  process.exit(1);
});
