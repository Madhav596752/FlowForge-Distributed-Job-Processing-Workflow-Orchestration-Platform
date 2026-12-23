import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { bootstrapService, ConfigError, loadConfig } from '@flowforge/shared';
import { workerConfigSchema } from './config.js';

/**
 * Worker process.
 * Current scope (Phase 1): validated config, unique worker identity, verified Postgres + Redis
 * connections, graceful shutdown. The dequeue/execute loop is added in the worker phase.
 */
async function main() {
  /** @type {import('./config.js').WorkerConfig} */
  let config;
  try {
    config = loadConfig(workerConfigSchema);
  } catch (err) {
    process.stderr.write(`${err instanceof ConfigError ? err.message : String(err)}\n`);
    process.exit(1);
  }

  const { logger } = await bootstrapService('worker', config);

  // Unique per process (not per machine): two workers on one host must never share an identity,
  // because lease ownership checks compare worker ids.
  const workerId = `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;

  logger.info(
    {
      workerId,
      concurrency: config.WORKER_CONCURRENCY,
      leaseTtlMs: config.WORKER_LEASE_TTL_MS,
      heartbeatIntervalMs: config.WORKER_HEARTBEAT_INTERVAL_MS,
    },
    'worker started (job execution loop not implemented yet)',
  );
}

void main();
