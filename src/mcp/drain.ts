import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { RequestId } from '@modelcontextprotocol/sdk/types.js';

export interface PendingRequests {
  /** Resolves true once every request received so far has been answered, or false after `timeoutMs`. */
  idle(timeoutMs: number): Promise<boolean>;
}

/**
 * [REQ-MCP-04] Tracks requests that have been received but not yet answered,
 * so shutdown can wait for their replies instead of dropping them.
 * A request counts as answered only once its response has been handed to the
 * transport (written to stdout), not merely when the tool handler returns.
 */
export function trackPendingRequests(transport: Transport): PendingRequests {
  const pending = new Set<RequestId>();
  const waiters = new Set<() => void>();

  const receive = transport.onmessage;
  transport.onmessage = (message, extra) => {
    if ('method' in message && 'id' in message) pending.add(message.id);
    receive?.(message, extra);
  };

  const send = transport.send.bind(transport);
  transport.send = async (message, options) => {
    try {
      await send(message, options);
    } finally {
      if (!('method' in message) && 'id' in message && message.id !== undefined) {
        pending.delete(message.id);
        if (pending.size === 0) for (const wake of waiters) wake();
      }
    }
  };

  return {
    idle: (timeoutMs) => {
      if (pending.size === 0) return Promise.resolve(true);
      return new Promise((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          waiters.delete(wake);
          resolve(true);
        };
        const timer = setTimeout(() => {
          waiters.delete(wake);
          resolve(false);
        }, timeoutMs);
        waiters.add(wake);
      });
    },
  };
}
