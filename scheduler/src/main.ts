import { bootstrapService, ConfigError, loadConfig } from '@flowforge/shared';
import { schedulerConfigSchema, type SchedulerConfig } from './config.js';

/**
 * Scheduler process.
 * Current scope (Phase 1): validated config, verified Postgres + Redis connections, graceful
 * shutdown. The cron tick loop (SKIP LOCKED over schedules_due_idx) is added in the scheduler phase.
 */
async function main(): Promise<void> {
  let config: SchedulerConfig;
  try {
    config = loadConfig(schedulerConfigSchema);
  } catch (err) {
    process.stderr.write(`${err instanceof ConfigError ? err.message : String(err)}\n`);
    process.exit(1);
  }

  const { logger } = await bootstrapService('scheduler', config);
  logger.info(
    { tickMs: config.SCHEDULER_TICK_MS, batchSize: config.SCHEDULER_BATCH_SIZE },
    'scheduler started (cron tick loop not implemented yet)',
  );
}

void main();
