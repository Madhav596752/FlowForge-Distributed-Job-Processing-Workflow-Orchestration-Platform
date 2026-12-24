import { randomUUID } from 'node:crypto';
import {
  baseEnvSchema,
  createDbPool,
  createLogger,
  createRedis,
  loadConfig,
  OutboxRelay,
  RedisQueue,
  withTransaction,
} from '@flowforge/shared';
import { HandlerRegistry } from '../worker/src/handlers/registry.js';
import { Worker } from '../worker/src/worker.js';

const envSchema = baseEnvSchema.pick({
  NODE_ENV: true,
  DATABASE_URL: true,
  REDIS_URL: true,
  PG_POOL_MAX: true,
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const LOW_COUNT = 50;
  const HIGH_COUNT = 3;

  const config = loadConfig(envSchema);
  const logger = createLogger({ service: 'priority-demo', level: 'warn' });
  const db = createDbPool({ connectionString: config.DATABASE_URL, max: 10, applicationName: 'ff-prio-demo', logger });
  const redis = createRedis({ url: config.REDIS_URL, connectionName: 'ff-prio-demo', logger });
  await redis.connect();

  const prefix = `ff-prio-demo-${randomUUID().slice(0, 6)}`;
  const queue = new RedisQueue(redis, { keyPrefix: prefix });

  const slug = `prio-demo-${randomUUID().slice(0, 8)}`;
  const { rows: tRows } = await db.query('INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id', [
    slug,
    'Priority Demo',
  ]);
  const tenantId = tRows[0].id;

  try {
    /** @type {Array<{ id: string, priority: string, rank: number }>} */
    const completionOrder = [];
    const registry = new HandlerRegistry();
    registry.register('demo_task', async (payload, ctx) => {
      await sleep(35);
      completionOrder.push({ id: ctx.jobId, priority: String(payload.priority), rank: completionOrder.length + 1 });
      return { ok: true };
    });

    // 1. Flood 50 LOW priority jobs FIRST
    await withTransaction(db, async (client) => {
      for (let i = 0; i < LOW_COUNT; i += 1) {
        const { rows } = await client.query(
          `INSERT INTO jobs (tenant_id, queue, type, priority, payload)
           VALUES ($1, 'default', 'demo_task', 'low', $2::jsonb) RETURNING id`,
          [tenantId, JSON.stringify({ priority: 'low', i })],
        );
        await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [rows[0].id]);
      }
    });

    // 2. Submit 3 HIGH priority jobs AFTER the 50 low-priority flood
    await withTransaction(db, async (client) => {
      for (let i = 0; i < HIGH_COUNT; i += 1) {
        const { rows } = await client.query(
          `INSERT INTO jobs (tenant_id, queue, type, priority, payload)
           VALUES ($1, 'default', 'demo_task', 'high', $2::jsonb) RETURNING id`,
          [tenantId, JSON.stringify({ priority: 'high', i })],
        );
        await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [rows[0].id]);
      }
    });

    const relay = new OutboxRelay({ db, queue, logger, batchSize: 100, pollIntervalMs: 20 });
    await relay.tick(); // Enqueue all 53 jobs into Redis before worker starts

    const worker = new Worker({
      workerId: 'prio-demo-worker',
      db,
      queue,
      registry,
      logger,
      queues: ['default'],
      concurrency: 2,
      pollIntervalMs: 20,
    });
    worker.start();

    const deadline = Date.now() + 15_000;
    while (completionOrder.length < LOW_COUNT + HIGH_COUNT && Date.now() < deadline) {
      await sleep(50);
    }
    await worker.stop();

    const highRanks = completionOrder.filter((x) => x.priority === 'high').map((x) => x.rank);
    const maxHighRank = Math.max(...highRanks);

    process.stdout.write(
      `${JSON.stringify(
        {
          totalJobs: LOW_COUNT + HIGH_COUNT,
          lowJobs: LOW_COUNT,
          highJobs: HIGH_COUNT,
          highJobCompletionRanks: highRanks,
          maxHighRank,
          firstTenCompletions: completionOrder.slice(0, 10).map((x) => `${x.rank}:${x.priority}`),
        },
        null,
        2,
      )}\n`,
    );

    if (highRanks.length !== HIGH_COUNT || maxHighRank > 10) {
      throw new Error(`Expected all ${HIGH_COUNT} high jobs to finish in top 10, got ranks: ${highRanks.join(', ')}`);
    }
  } finally {
    const keys = await redis.keys(`${prefix}:*`);
    if (keys.length > 0) await redis.del(...keys);
    await db.query('DELETE FROM jobs WHERE tenant_id = $1', [tenantId]);
    await db.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
    await redis.quit();
    await db.end();
  }
}

main().catch((err) => {
  process.stderr.write(`${String(err?.stack ?? err)}\n`);
  process.exit(1);
});
