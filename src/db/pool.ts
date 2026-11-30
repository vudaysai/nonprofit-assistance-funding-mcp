import pg from 'pg';

// pg returns BIGINT (OID 20) as a string by default. Money is stored as
// BIGINT cents, so parse to number and refuse anything beyond 2^53.
pg.types.setTypeParser(pg.types.builtins.INT8, (value: string) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new RangeError(`BIGINT value ${value} exceeds safe integer range`);
  return n;
});

export type Pool = pg.Pool;
export type DbClient = pg.PoolClient;

export function createPool(connectionString: string, max = 5): Pool {
  return new pg.Pool({ connectionString, max, application_name: 'nonprofit-assistance-funding-mcp' });
}

/**
 * Runs fn in one transaction scoped to a nonprofit. The tenant is set with
 * set_config(..., is_local => true), so it lasts only for this transaction and
 * is safe with pooled (and transaction-pooled) connections. RLS policies read it.
 */
export async function withTenant<T>(
  pool: Pool,
  nonprofitId: string,
  fn: (client: DbClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.nonprofit_id', $1, true)", [nonprofitId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      broken = rollbackErr as Error;
    }
    throw err;
  } finally {
    // Destroy the connection if rollback failed so it is never reused mid-transaction.
    client.release(broken);
  }
}
