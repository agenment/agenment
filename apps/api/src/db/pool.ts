import pg from 'pg';

const { Pool } = pg;

export const DATABASE_URL =
  process.env.DATABASE_URL || 'postgresql://agenment:agenment_dev_pass@127.0.0.1:5439/agenment';

export const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 20
});

export async function withTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Executes a PostgreSQL transaction with `app.current_company_id` bound locally,
 * activating database-level Row-Level Security (FORCE ROW LEVEL SECURITY) across all tenant tables.
 */
export async function withTenantTx<T>(
  companyId: string,
  fn: (client: pg.PoolClient) => Promise<T>
): Promise<T> {
  return withTx(async (client) => {
    await client.query(`SET LOCAL ROLE agenment_app`);
    await client.query(`SELECT set_config('app.current_company_id', $1, true)`, [companyId]);
    return fn(client);
  });
}
