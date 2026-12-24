import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDbPool,
  createLogger,
  createRedis,
  Migrator,
  OutboxRelay,
  RedisQueue,
  withTransaction,
} from '@flowforge/shared';
import { createTestDatabase, repoMigrationsDir } from '../../shared/test/helpers/test-db.js';
import { HandlerRegistry } from '../src/handlers/registry.js';
import { createDefaultRegistry } from '../src/handlers/sample-handlers.js';
import { Worker } from '../src/worker.js';

const logger = createLogger({ service: 'worker-int-test', level: 'silent' });
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';

const redisPrefix = `ff-wint-${randomUUID().slice(0, 8)}`;
let testDb;
/** @type {import('@flowforge/shared').DbPool} */
let db;
/** @type {import('ioredis').Redis} */
let redis;
/** @type {RedisQueue} */
let queue;
/** @type {string} */
let tenantId;

beforeAll(async () => {
  testDb = await createTestDatabase();
  await new Migrator({ connectionString: testDb.url, migrationsDir: repoMigrationsDir, logger }).up();
  db = createDbPool({ connectionString: testDb.url, max: 10, applicationName: 'ff-worker-int', logger });
  redis = createRedis({ url: redisUrl, connectionName: 'ff-worker-int', logger });
  await redis.connect();
  queue = new RedisQueue(redis, { keyPrefix: redisPrefix });

  const { rows } = await db.query(
    `INSERT INTO tenants (slug, name) VALUES ($1, 'Worker Test Tenant') RETURNING id`,
    [`w-test-${randomUUID().slice(0, 8)}`],
  );
  tenantId = rows[0].id;
});

beforeEach(async () => {
  // Clean Redis keys between tests so each test starts with empty queues.
  const keys = await redis.keys(`${redisPrefix}:*`);
  if (keys.length > 0) await redis.del(...keys);
});

afterAll(async () => {
  await redis?.quit();
  await db?.end();
  await testDb?.drop();
});

/**
 * Insert a job + outbox row just like POST /jobs does.
 * @param {{ queue?: string, type?: string, priority?: 'high' | 'normal' | 'low', payload?: Record<string, unknown> }} [opts]
 * @returns {Promise<string>}
 */
async function createPendingJob(opts = {}) {
  return withTransaction(db, async (client) => {
    const { rows } = await client.query(
      `INSERT INTO jobs (tenant_id, queue, type, priority, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING id`,
      [
        tenantId,
        opts.queue ?? 'default',
        opts.type ?? 'send_email',
        opts.priority ?? 'normal',
        JSON.stringify(opts.payload ?? {}),
      ],
    );
    const jobId = rows[0].id;
    await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [jobId]);
    return jobId;
  });
}

/**
 * Poll Postgres until predicate returns a truthy value.
 * @template T
 * @param {() => Promise<T | null>} fn
 * @param {number} [timeoutMs=5000]
 * @returns {Promise<T>}
 */
async function waitFor(fn, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('OutboxRelay + Worker end-to-end', () => {
  it('moves job PENDING -> QUEUED -> RUNNING -> COMPLETED and records SUCCEEDED attempt', async () => {
    const jobId = await createPendingJob({
      type: 'send_email',
      payload: { to: 'mentor@flowforge.dev', durationMs: 20 },
    });

    const relay = new OutboxRelay({ db, queue, logger });
    const { relayed } = await relay.tick();
    expect(relayed).toBe(1);

    const afterRelay = await db.query('SELECT status FROM jobs WHERE id = $1', [jobId]);
    expect(afterRelay.rows[0].status).toBe('QUEUED');

    const worker = new Worker({
      workerId: 'worker-e2e-1',
      db,
      queue,
      registry: createDefaultRegistry({ defaultDurationMs: 20 }),
      logger,
      queues: ['default'],
      concurrency: 2,
      pollIntervalMs: 30,
    });
    worker.start();

    const completed = await waitFor(async () => {
      const { rows } = await db.query('SELECT * FROM jobs WHERE id = $1', [jobId]);
      return rows[0].status === 'COMPLETED' ? rows[0] : null;
    });

    await worker.stop();

    expect(completed.attempts).toBe(1);
    expect(completed.lease_version).toBe(1);
    expect(completed.locked_by).toBeNull();
    expect(completed.result).toMatchObject({ to: 'mentor@flowforge.dev' });

    const attempts = await db.query('SELECT * FROM job_attempts WHERE job_id = $1', [jobId]);
    expect(attempts.rowCount).toBe(1);
    expect(attempts.rows[0]).toMatchObject({
      attempt_number: 1,
      lease_version: 1,
      worker_id: 'worker-e2e-1',
      status: 'SUCCEEDED',
    });

    // Redis processing ZSET and lease key must be cleaned up
    expect(await redis.zcard(queue.processingKey)).toBe(0);
    expect(await redis.get(queue.leaseKey(jobId))).toBeNull();
  });

  it('enforces configurable worker concurrency limit', async () => {
    let currentConcurrent = 0;
    let maxObserved = 0;

    const registry = new HandlerRegistry();
    registry.register('slow_task', async () => {
      currentConcurrent += 1;
      maxObserved = Math.max(maxObserved, currentConcurrent);
      await new Promise((r) => setTimeout(r, 80));
      currentConcurrent -= 1;
      return { ok: true };
    });

    const jobIds = await Promise.all([
      createPendingJob({ type: 'slow_task' }),
      createPendingJob({ type: 'slow_task' }),
      createPendingJob({ type: 'slow_task' }),
      createPendingJob({ type: 'slow_task' }),
    ]);

    const relay = new OutboxRelay({ db, queue, logger });
    await relay.tick();

    const worker = new Worker({
      workerId: 'worker-conc-1',
      db,
      queue,
      registry,
      logger,
      queues: ['default'],
      concurrency: 2,
      pollIntervalMs: 20,
    });
    worker.start();

    await waitFor(async () => {
      const { rows } = await db.query(
        `SELECT count(*)::int AS c FROM jobs WHERE id = ANY($1::uuid[]) AND status = 'COMPLETED'`,
        [jobIds],
      );
      return rows[0].c === 4 ? true : null;
    });

    await worker.stop();
    expect(maxObserved).toBe(2);
  });

  it('drains in-flight jobs on graceful shutdown (stop)', async () => {
    let handlerFinished = false;
    const registry = new HandlerRegistry();
    registry.register('drain_test', async () => {
      await new Promise((r) => setTimeout(r, 150));
      handlerFinished = true;
      return { drained: true };
    });

    const jobId = await createPendingJob({ type: 'drain_test' });
    await new OutboxRelay({ db, queue, logger }).tick();

    const worker = new Worker({
      workerId: 'worker-drain-1',
      db,
      queue,
      registry,
      logger,
      queues: ['default'],
      concurrency: 1,
      pollIntervalMs: 20,
    });
    worker.start();

    // Wait until the job is actively RUNNING in Postgres, then trigger shutdown.
    await waitFor(async () => {
      const { rows } = await db.query('SELECT status FROM jobs WHERE id = $1', [jobId]);
      return rows[0].status === 'RUNNING' ? true : null;
    });

    await worker.stop();

    expect(handlerFinished).toBe(true);
    const { rows } = await db.query('SELECT status FROM jobs WHERE id = $1', [jobId]);
    expect(rows[0].status).toBe('COMPLETED');
  });

  it('prevents a stale lease token from acking another worker lease in Redis', async () => {
    const jobId = randomUUID();
    await queue.enqueue({ jobId, queue: 'default', priority: 'normal' });

    const popped = await queue.dequeue({
      readyKeys: [queue.readyKey('default', 'normal')],
      workerId: 'worker-2',
      leaseToken: 'token-2',
      leaseTtlMs: 30_000,
    });
    expect(popped).toBe(jobId);

    // Worker 1 tries to ack with an old token -> rejected!
    const staleAck = await queue.ack({ jobId, workerId: 'worker-1', leaseToken: 'token-1' });
    expect(staleAck).toBe(false);
    expect(await redis.get(queue.leaseKey(jobId))).toBe('worker-2:token-2');

    // Worker 2 acks with valid token -> succeeds!
    const validAck = await queue.ack({ jobId, workerId: 'worker-2', leaseToken: 'token-2' });
    expect(validAck).toBe(true);
  });
});
