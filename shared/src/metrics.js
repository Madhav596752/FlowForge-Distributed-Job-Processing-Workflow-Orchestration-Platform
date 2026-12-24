import { createServer } from 'node:http';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * Create an isolated Prometheus Registry + all FlowForge metrics for a service.
 * Using a per-instance Registry avoids global-registry collisions across tests.
 * @param {string} service
 */
export function createMetrics(service) {
  const register = new Registry();
  register.setDefaultLabels({ service });
  collectDefaultMetrics({ register });

  const jobsEnqueued = new Counter({
    name: 'flowforge_jobs_enqueued_total',
    help: 'Total jobs enqueued into FlowForge',
    labelNames: ['queue', 'priority'],
    registers: [register],
  });

  const jobsCompleted = new Counter({
    name: 'flowforge_jobs_completed_total',
    help: 'Total jobs completed successfully',
    labelNames: ['queue', 'type'],
    registers: [register],
  });

  const jobsFailed = new Counter({
    name: 'flowforge_jobs_failed_total',
    help: 'Total failed job attempts',
    labelNames: ['queue', 'type', 'error_code'],
    registers: [register],
  });

  const jobsRetried = new Counter({
    name: 'flowforge_jobs_retried_total',
    help: 'Total job attempts scheduled for retry',
    labelNames: ['queue', 'type'],
    registers: [register],
  });

  const jobsDead = new Counter({
    name: 'flowforge_jobs_dead_letter_total',
    help: 'Total jobs moved to DEAD_LETTER',
    labelNames: ['queue', 'type'],
    registers: [register],
  });

  const jobDurationSeconds = new Histogram({
    name: 'flowforge_job_duration_seconds',
    help: 'Job execution duration in seconds',
    labelNames: ['queue', 'type'],
    buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [register],
  });

  const queueDepth = new Gauge({
    name: 'flowforge_queue_depth',
    help: 'Current number of jobs by queue and status',
    labelNames: ['queue', 'status'],
    registers: [register],
  });

  const activeWorkers = new Gauge({
    name: 'flowforge_active_workers',
    help: 'Number of active workers with live heartbeats',
    registers: [register],
  });

  const lockFailures = new Counter({
    name: 'flowforge_lock_failures_total',
    help: 'Distributed lock / fencing / lease-expiry failures detected',
    labelNames: ['source'],
    registers: [register],
  });

  const httpRequests = new Counter({
    name: 'flowforge_http_requests_total',
    help: 'Total HTTP requests handled by API',
    labelNames: ['method', 'route', 'status_code'],
    registers: [register],
  });

  return {
    register,
    jobsEnqueued,
    jobsCompleted,
    jobsFailed,
    jobsRetried,
    jobsDead,
    jobDurationSeconds,
    queueDepth,
    activeWorkers,
    lockFailures,
    httpRequests,
  };
}

/**
 * Refresh cluster-wide gauges (`flowforge_queue_depth`, `flowforge_active_workers`)
 * from Postgres and Redis before serving `/metrics`.
 * @param {{
 *   db?: import('./db/pool.js').DbPool | null,
 *   redis?: import('ioredis').Redis | null,
 *   queue?: import('./queue/redis-queue.js').RedisQueue | null,
 *   metrics: ReturnType<typeof createMetrics>,
 * }} params
 */
export async function refreshClusterGauges({ db, redis, queue, metrics }) {
  if (db) {
    const { rows } = await db.query(
      `SELECT queue, status, count(*)::int AS c
       FROM jobs
       WHERE status IN ('PENDING', 'QUEUED', 'RUNNING', 'RETRY_WAIT', 'DEAD_LETTER')
       GROUP BY queue, status`,
    );
    metrics.queueDepth.reset();
    for (const row of rows) {
      metrics.queueDepth.set({ queue: row.queue, status: row.status }, row.c);
    }
  }

  if (redis) {
    const key = queue ? queue.activeWorkersKey : 'ff:workers:active';
    const count = await redis.zcard(key);
    metrics.activeWorkers.set(count);
  }
}

/**
 * Start a lightweight HTTP `/metrics` server for background services (worker, scheduler, reaper).
 * @param {{
 *   port: number,
 *   host?: string,
 *   metrics: ReturnType<typeof createMetrics>,
 *   logger: import('./logger.js').Logger,
 * }} options
 * @returns {Promise<{ close: () => Promise<void> }>}
 */
export async function startMetricsServer({ port, host = '0.0.0.0', metrics, logger }) {
  const server = createServer(async (req, res) => {
    if (req.url === '/metrics') {
      try {
        res.statusCode = 200;
        res.setHeader('Content-Type', metrics.register.contentType);
        res.end(await metrics.register.metrics());
      } catch (err) {
        res.statusCode = 500;
        res.end(err instanceof Error ? err.message : 'metrics error');
      }
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  logger.info({ host, port }, 'metrics server listening');

  return {
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections();
      }),
  };
}
