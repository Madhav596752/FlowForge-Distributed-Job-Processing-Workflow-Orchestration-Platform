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
import { HandlerRegistry } from '../../worker/src/handlers/registry.js';
import { Worker } from '../../worker/src/worker.js';
import { Reaper } from '../src/reaper.js';

const logger = createLogger({ service: 'reaper-int-test', level: 'silent' });
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const redisPrefix = `ff-reaper-${randomUUID().slice(0, 8)}`;

/** @type {import('../../shared/test/helpers/test-db.js').TestDatabase} */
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
  db = createDbPool({ connectionString: testDb.url, max: 10, applicationName: 'ff-reaper-int', logger });
  redis = createRedis({ url: redisUrl, connectionName: 'ff-reaper-int', logger });
  await redis.connect();
  queue = new RedisQueue(redis, { keyPrefix: redisPrefix });

  const { rows } = await db.query(
    'INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id',
    [`r-test-${randomUUID().slice(0, 8)}`, 'Reaper Test Tenant'],
  );
  tenantId = rows[0].id;
});

beforeEach(async () => {
  const keys = await redis.keys(`${redisPrefix}:*`);
  if (keys.length > 0) await redis.del(...keys);
});

afterAll(async () => {
  await redis?.quit();
  await db?.end();
  await testDb?.drop();
});

/**
 * @template T
 * @param {() => Promise<T | null>} fn
 * @param {number} [timeoutMs=6000]
 * @returns {Promise<T>}
 */
async function waitFor(fn, timeoutMs = 6_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe('Heartbeats + Reaper crash recovery', () => {
  it('worker heartbeats extend the lock so a long job outlives leaseTtlMs without being reaped', async () => {
    const jobId = await withTransaction(db, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO jobs (tenant_id, queue, type) VALUES ($1, 'default', 'long_task') RETURNING id`,
        [tenantId],
      );
      await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [rows[0].id]);
      return rows[0].id;
    });

    const registry = new HandlerRegistry();
    registry.register('long_task', async () => {
      // Runs 450ms (> 200ms leaseTtlMs!), kept alive by 60ms heartbeats.
      await new Promise((r) => setTimeout(r, 450));
      return { survived: true };
    });

    const relay = new OutboxRelay({ db, queue, logger, pollIntervalMs: 25 });
    const worker = new Worker({
      workerId: 'w-hb-alive',
      db,
      queue,
      registry,
      logger,
      queues: ['default'],
      concurrency: 1,
      leaseTtlMs: 200,
      heartbeatIntervalMs: 60,
      pollIntervalMs: 25,
    });
    const reaper = new Reaper({ db, queue, logger, intervalMs: 70 });

    relay.start();
    worker.start();
    reaper.start();

    const completed = await waitFor(async () => {
      const { rows } = await db.query('SELECT * FROM jobs WHERE id = $1', [jobId]);
      return rows[0].status === 'COMPLETED' ? rows[0] : null;
    });

    await reaper.stop();
    await worker.stop();
    await relay.stop();

    // Never reaped: finished on attempt 1, lease_version 1!
    expect(completed.attempts).toBe(1);
    expect(completed.lease_version).toBe(1);
    expect(completed.result).toEqual({ survived: true });
  });

  it('reaper detects expired worker leases, prunes dead workers, and requeues for another worker', async () => {
    // Simulate a dead worker that left a RUNNING job with an expired lease
    const { rows: jRows } = await db.query(
      `INSERT INTO jobs (tenant_id, queue, type, status, attempts, max_attempts, lease_version, locked_by, lease_expires_at)
       VALUES ($1, 'default', 'recover_me', 'RUNNING', 1, 3, 1, 'dead-worker-99', now() - interval '5 seconds')
       RETURNING id`,
      [tenantId],
    );
    const jobId = jRows[0].id;
    await db.query(
      `INSERT INTO job_attempts (job_id, attempt_number, lease_version, worker_id, status)
       VALUES ($1, 1, 1, 'dead-worker-99', 'RUNNING')`,
      [jobId],
    );
    // Register dead worker in active set without an alive hb key
    await redis.zadd(queue.activeWorkersKey, Date.now() - 30_000, 'dead-worker-99');

    const reaper = new Reaper({ db, queue, logger });
    const sweep = await reaper.tick();
    expect(sweep.deadWorkers).toEqual(['dead-worker-99']);
    expect(sweep.reclaimed).toBe(1);

    // Live worker picks up the reclaimed job and completes it
    const registry = new HandlerRegistry();
    registry.register('recover_me', async (_p, ctx) => ({ recoveredBy: ctx.workerId, leaseVersion: ctx.leaseVersion }));

    const worker = new Worker({
      workerId: 'w-survivor-1',
      db,
      queue,
      registry,
      logger,
      queues: ['default'],
      concurrency: 1,
      pollIntervalMs: 25,
    });
    worker.start();

    const completed = await waitFor(async () => {
      const { rows } = await db.query('SELECT * FROM jobs WHERE id = $1', [jobId]);
      return rows[0].status === 'COMPLETED' ? rows[0] : null;
    });

    await worker.stop();

    expect(completed.attempts).toBe(2);
    expect(completed.lease_version).toBe(2);
    expect(completed.result).toEqual({ recoveredBy: 'w-survivor-1', leaseVersion: 2 });

    const attempts = await db.query(
      'SELECT attempt_number, lease_version, status, error_code FROM job_attempts WHERE job_id = $1 ORDER BY lease_version',
      [jobId],
    );
    expect(attempts.rows).toEqual([
      { attempt_number: 1, lease_version: 1, status: 'LEASE_EXPIRED', error_code: 'LEASE_EXPIRED' },
      { attempt_number: 2, lease_version: 2, status: 'SUCCEEDED', error_code: null },
    ]);
  });

  it('reaper moves expired job to DEAD_LETTER when max_attempts is exhausted', async () => {
    const { rows } = await db.query(
      `INSERT INTO jobs (tenant_id, queue, type, status, attempts, max_attempts, lease_version, locked_by, lease_expires_at)
       VALUES ($1, 'default', 'exhausted_task', 'RUNNING', 2, 2, 2, 'dead-worker-2', now() - interval '5 seconds')
       RETURNING id`,
      [tenantId],
    );
    const jobId = rows[0].id;
    await db.query(
      `INSERT INTO job_attempts (job_id, attempt_number, lease_version, worker_id, status)
       VALUES ($1, 2, 2, 'dead-worker-2', 'RUNNING')`,
      [jobId],
    );

    const reaper = new Reaper({ db, queue, logger });
    const sweep = await reaper.tick();
    expect(sweep.deadLettered).toBe(1);

    const { rows: after } = await db.query('SELECT status, finished_at FROM jobs WHERE id = $1', [jobId]);
    expect(after[0].status).toBe('DEAD_LETTER');
    expect(after[0].finished_at).not.toBeNull();
    expect(await redis.zscore(queue.dlqKey, jobId)).not.toBeNull();
  });
});
