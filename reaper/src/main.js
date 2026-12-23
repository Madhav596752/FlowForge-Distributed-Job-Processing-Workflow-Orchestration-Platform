import { bootstrapService, ConfigError, loadConfig } from '@flowforge/shared';
import { reaperConfigSchema } from './config.js';

/**
 * Reaper process.
 * Current scope (Phase 1): validated config, verified Postgres + Redis connections, graceful
 * shutdown. Expired-lease recovery (jobs_running_lease_idx) and Redis reconciliation
 * (jobs_runnable_idx) are added in the reaper phase.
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

  const { logger } = await bootstrapService('reaper', config);
  logger.info({ intervalMs: config.REAPER_INTERVAL_MS }, 'reaper started (recovery loop not implemented yet)');
}

void main();
