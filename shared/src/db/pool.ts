import pg from 'pg';
import type { Logger } from '../logger.js';

export type DbPool = pg.Pool;
export type DbClient = pg.PoolClient;

export interface CreateDbPoolOptions {
  connectionString: string;
  max: number;
  /** Shows up in `pg_stat_activity.application_name` — lets you see which service holds a connection. */
  applicationName: string;
  logger: Logger;
}

export function createDbPool(options: CreateDbPoolOptions): DbPool {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.max,
    application_name: options.applicationName,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });

  // Without this listener, an error on an IDLE pooled client (e.g. Postgres restarted)
  // is emitted as an unhandled 'error' event and crashes the whole Node process.
  pool.on('error', (err) => {
    options.logger.error({ err }, 'idle postgres client error');
  });

  return pool;
}

/**
 * Run `fn` inside BEGIN/COMMIT on one dedicated connection. Any throw => ROLLBACK.
 * Every statement must use the `client` passed in — using `pool.query` inside would run
 * on a DIFFERENT connection, outside the transaction.
 */
export async function withTransaction<T>(
  pool: DbPool,
  fn: (client: DbClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    client.release();
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
      client.release();
    } catch (rollbackErr) {
      // Connection is in an unknown state: destroy it instead of returning it to the pool.
      client.release(rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr)));
    }
    throw err;
  }
}
