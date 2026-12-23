import pg from 'pg';

/** @typedef {pg.Pool} DbPool */
/** @typedef {pg.PoolClient} DbClient */
/** @typedef {import('../logger.js').Logger} Logger */

/**
 * @typedef {Object} CreateDbPoolOptions
 * @property {string} connectionString
 * @property {number} max
 * @property {string} applicationName Shows up in `pg_stat_activity.application_name`.
 * @property {Logger} logger
 */

/**
 * Create a PostgreSQL connection pool with an idle-client error listener.
 * @param {CreateDbPoolOptions} options
 * @returns {DbPool}
 */
export function createDbPool(options) {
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
 * @template T
 * @param {DbPool} pool
 * @param {(client: DbClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTransaction(pool, fn) {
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
