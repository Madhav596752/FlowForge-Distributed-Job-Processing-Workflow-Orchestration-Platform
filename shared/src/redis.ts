import { Redis } from 'ioredis';
import type { Logger } from './logger.js';

export type { Redis };

export interface CreateRedisOptions {
  url: string;
  /** Visible in `CLIENT LIST` — tells you which service owns a Redis connection. */
  connectionName: string;
  logger: Logger;
}

/**
 * Creates a Redis client that does NOT connect until `await redis.connect()` is called,
 * so boot code can fail fast with a clear error instead of retrying silently forever.
 */
export function createRedis(options: CreateRedisOptions): Redis {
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
