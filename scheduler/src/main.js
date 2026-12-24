import { bootstrapService, ConfigError, loadConfig, RedisQueue } from '@flowforge/shared';
import { schedulerConfigSchema } from './config.js';
import { Scheduler } from './scheduler.js';

/**
 * Scheduler process:
 * Claims due cron schedules with `FOR UPDATE SKIP LOCKED`, creates jobs + outbox events,
 * and promotes due delayed jobs in Redis.
 */
async function main() {
  /** @type {import('./config.js').SchedulerConfig} */
  let config;
  try {
    config = loadConfig(schedulerConfigSchema);
  } catch (err) {
    process.stderr.write(`${err instanceof ConfigError ? err.message : String(err)}\n`);
    process.exit(1);
  }

  const { logger, db, redis, shutdown } = await bootstrapService('scheduler', config);
  const queue = new RedisQueue(redis);
  const scheduler = new Scheduler({
    db,
    queue,
    logger,
    tickMs: config.SCHEDULER_TICK_MS,
    batchSize: config.SCHEDULER_BATCH_SIZE,
  });

  shutdown.register('scheduler', () => scheduler.stop());
  scheduler.start();
}

void main();
