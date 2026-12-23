import { redactUrl } from './config.js';
import { createDbPool } from './db/pool.js';
import { createLogger } from './logger.js';
import { createRedis } from './redis.js';
import { ShutdownManager } from './shutdown.js';

/**
 * @template C
 * @typedef {Object} ServiceContext
 * @property {string} service
 * @property {C} config
 * @property {import('./logger.js').Logger} logger
 * @property {import('./db/pool.js').DbPool} db
 * @property {import('ioredis').Redis} redis
 * @property {ShutdownManager} shutdown
 */

/**
 * Common boot sequence for every backend process:
 *   logger -> shutdown handlers -> Postgres pool -> Redis -> verify both answer.
 *
 * If a dependency is unreachable we exit(1) instead of retrying forever: Docker / Kubernetes
 * restart policies own retries, and a crash-looping container is far easier to notice than a
 * "running" process that silently does nothing.
 * @template {import('./config.js').BaseConfig} C
 * @param {string} service
 * @param {C} config
 * @returns {Promise<ServiceContext<C>>}
 */
export async function bootstrapService(service, config) {
  const logger = createLogger({ service, level: config.LOG_LEVEL, pretty: config.LOG_PRETTY });
  const shutdown = new ShutdownManager(logger, config.SHUTDOWN_TIMEOUT_MS);
  shutdown.installProcessHandlers();

  const db = createDbPool({
    connectionString: config.DATABASE_URL,
    max: config.PG_POOL_MAX,
    applicationName: `flowforge-${service}`,
    logger,
  });
  shutdown.register('postgres', () => db.end());

  const redis = createRedis({ url: config.REDIS_URL, connectionName: `flowforge-${service}`, logger });
  shutdown.register('redis', async () => {
    await redis.quit();
  });

  try {
    await Promise.all([db.query('SELECT 1'), redis.connect()]);
  } catch (err) {
    logger.fatal(
      { err, databaseUrl: redactUrl(config.DATABASE_URL), redisUrl: redactUrl(config.REDIS_URL) },
      'could not connect to dependencies at boot',
    );
    await shutdown.shutdown('boot_failure');
    process.exit(1);
  }

  logger.info(
    { nodeEnv: config.NODE_ENV, databaseUrl: redactUrl(config.DATABASE_URL), redisUrl: redactUrl(config.REDIS_URL) },
    'dependencies connected',
  );
  return { service, config, logger, db, redis, shutdown };
}
