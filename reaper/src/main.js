import { bootstrapService, ConfigError, loadConfig, RedisQueue } from '@flowforge/shared';
import { reaperConfigSchema } from './config.js';
import { Reaper } from './reaper.js';

/**
 * Reaper process:
 * Recovers jobs from dead/stalled workers (expired leases) and reconciles overdue jobs.
 */
async function main() {
  /** @type {import('./config.js').ReaperConfig} */
  let config;
  try {
    config = loadConfig(reaperConfigSchema);
  } catch (err) {
    process.stderr.write(`${err instanceof ConfigError ? err.message : String(err)}\n`);
    process.exit(1);
  }

  const { logger, db, redis, shutdown } = await bootstrapService('reaper', config);
  const queue = new RedisQueue(redis);
  const reaper = new Reaper({
    db,
    queue,
    logger,
    intervalMs: config.REAPER_INTERVAL_MS,
    batchSize: config.REAPER_BATCH_SIZE,
  });

  shutdown.register('reaper', () => reaper.stop());
  reaper.start();
}

void main();
