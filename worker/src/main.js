import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import {
  bootstrapService,
  ConfigError,
  createMetrics,
  loadConfig,
  OutboxRelay,
  RedisQueue,
  startMetricsServer,
} from '@flowforge/shared';
import { workerConfigSchema } from './config.js';
import { createDefaultRegistry } from './handlers/sample-handlers.js';
import { Worker } from './worker.js';

/**
 * Worker process:
 * - Runs OutboxRelay (moves `PENDING` Postgres jobs into Redis `QUEUED` lists).
 * - Pulls jobs with `WORKER_CONCURRENCY`, runs registered handlers, updates Postgres, acks Redis.
 * - Drains in-flight jobs gracefully on SIGTERM/SIGINT.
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

  const { logger, db, redis, shutdown } = await bootstrapService('worker', config);

  // Unique per process (not per machine): two workers on one host must never share an identity,
  // because lease ownership checks compare worker ids.
  const workerId = `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;

  const queue = new RedisQueue(redis);
  const relay = new OutboxRelay({ db, queue, logger });
  const metrics = createMetrics('worker');
  const registry = createDefaultRegistry({
    defaultDurationMs: config.WORKER_HANDLER_DURATION_MS,
    defaultFailureRate: config.WORKER_HANDLER_FAILURE_RATE,
  });

  if (config.METRICS_PORT > 0) {
    const metricsServer = await startMetricsServer({ port: config.METRICS_PORT, metrics, logger });
    shutdown.register('metrics-server', () => metricsServer.close());
  }

  const worker = new Worker({
    workerId,
    db,
    queue,
    registry,
    logger,
    metrics,
    queues: config.WORKER_QUEUES,
    concurrency: config.WORKER_CONCURRENCY,
    leaseTtlMs: config.WORKER_LEASE_TTL_MS,
    heartbeatIntervalMs: config.WORKER_HEARTBEAT_INTERVAL_MS,
    pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
    retryBaseMs: config.WORKER_RETRY_BASE_MS,
    retryMaxMs: config.WORKER_RETRY_MAX_MS,
    retryJitter: config.WORKER_RETRY_JITTER,
    typeConcurrencyLimits: config.WORKER_TYPE_CONCURRENCY,
  });

  // Registered LAST => runs FIRST on shutdown (drains jobs before Redis/Postgres close).
  shutdown.register('outbox-relay', () => relay.stop());
  shutdown.register('worker', () => worker.stop());

  relay.start();
  worker.start();
}

void main();
