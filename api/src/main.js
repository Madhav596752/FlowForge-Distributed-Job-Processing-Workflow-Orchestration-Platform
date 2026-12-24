import { createServer } from 'node:http';
import {
  bootstrapService,
  checkReadiness,
  ConfigError,
  loadConfig,
  postgresCheck,
  redisCheck,
  RedisQueue,
  TokenBucketRateLimiter,
} from '@flowforge/shared';
import { createApp } from './app.js';
import { apiConfigSchema } from './config.js';

async function main() {
  /** @type {import('./config.js').ApiConfig} */
  let config;
  try {
    config = loadConfig(apiConfigSchema);
  } catch (err) {
    // No logger yet (its level comes from config) -> plain stderr, then exit non-zero.
    process.stderr.write(`${err instanceof ConfigError ? err.message : String(err)}\n`);
    process.exit(1);
  }

  const { logger, db, redis, shutdown } = await bootstrapService('api', config);

  const rateLimiter = new TokenBucketRateLimiter(redis, {
    capacity: config.API_RATE_LIMIT_CAPACITY,
    refillRatePerSec: config.API_RATE_LIMIT_REFILL_PER_SEC,
  });

  const app = createApp({
    logger,
    db,
    redis,
    queue: new RedisQueue(redis),
    rateLimiter,
    bodyLimit: config.API_BODY_LIMIT,
    checkReadiness: () => checkReadiness({ postgres: postgresCheck(db), redis: redisCheck(redis) }),
    isShuttingDown: () => shutdown.isShuttingDown,
  });
  const server = createServer(app);

  await new Promise((resolve, reject) => {
    server.once('error', reject); // e.g. EADDRINUSE
    server.listen(config.PORT, config.HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });

  // Registered LAST => runs FIRST on shutdown: stop accepting requests, let in-flight ones
  // finish, and only then (later hooks) close Redis and Postgres.
  shutdown.register('http-server', () => {
    return new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      server.closeIdleConnections();
    });
  });

  logger.info({ host: config.HOST, port: config.PORT }, 'api listening');
}

void main();
