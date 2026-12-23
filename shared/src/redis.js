import { Redis } from 'ioredis';

/** @typedef {import('./logger.js').Logger} Logger */

/**
 * @typedef {Object} CreateRedisOptions
 * @property {string} url
 * @property {string} connectionName Visible in `CLIENT LIST`.
 * @property {Logger} logger
 */

/**
 * Creates a Redis client that does NOT connect until `await redis.connect()` is called,
 * so boot code can fail fast with a clear error instead of retrying silently forever.
 * @param {CreateRedisOptions} options
 * @returns {Redis}
 */
export function createRedis(options) {
  const redis = new Redis(options.url, {
    connectionName: options.connectionName,
    lazyConnect: true,
    // Fail a command after 3 reconnect attempts instead of queueing it in memory forever.
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
  });

  redis.on('error', (err) => {
    options.logger.error({ err }, 'redis connection error');
  });

  return redis;
}
