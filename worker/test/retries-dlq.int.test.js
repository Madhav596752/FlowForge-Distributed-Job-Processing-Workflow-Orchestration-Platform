import { createHash, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  checkReadiness,
  createDbPool,
  createLogger,
  createRedis,
  Migrator,
  OutboxRelay,
  RedisQueue,
} from '@flowforge/shared';
import { createApp } from '../../api/src/app.js';
import { createTestDatabase, repoMigrationsDir } from '../../shared/test/helpers/test-db.js';
import { HandlerRegistry, JobExecutionError } from '../src/handlers/registry.js';
import { Worker } from '../src/worker.js';

const logger = createLogger({ service: 'retries-dlq-test', level: 'silent' });
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';

const redisPrefix = `ff-rint-${randomUUID().slice(0, 8)}`;
let testDb;
/** @type {import('@flowforge/shared').DbPool} */
let db;
/** @type {import('ioredis').Redis} */
let redis;
/** @type {RedisQueue} */
let queue;
/** @type {import('express').Express} */
let app;
/** @type {string} */
let apiKey;

beforeAll(async () => {
  testDb = await createTestDatabase();
  await new Migrator({ connectionString: testDb.url, migrationsDir: repoMigrationsDir, logger }).up();
  db = createDbPool({ connectionString: testDb.url, max: 10, applicationName: 'ff-retries-int', logger });
  redis = createRedis({ url: redisUrl, connectionName: 'ff-retries-int', logger });
  await redis.connect();
  queue = new RedisQueue(redis, { keyPrefix: redisPrefix });

  const slug = `dlq-t-${randomUUID().slice(0, 8)}`;
  const { rows } = await db.query('INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id', [slug, 'DLQ Test']);
  const tenantId = rows[0].id;

  const prefix = randomBytes(6).toString('hex');
  const secret = randomBytes(24).toString('base64url');
  apiKey = `ff_${prefix}_${secret}`;
  const keyHash = createHash('sha256').update(apiKey, 'utf8').digest();
  await db.query(
    `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, scopes)
     VALUES ($1, 'dlq-key', $2, $3, ARRAY['jobs:read', 'jobs:write'])`,
    [tenantId, prefix, keyHash],
  );

  app = createApp({
    logger,
    db,
    queue,
    checkReadiness: () => checkReadiness({ postgres: () => db.query('SELECT 1').then(() => undefined) }),
    isShuttingDown: () => false,
  });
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
 * @param {number} [timeoutMs=8000]
 * @returns {Promise<T>}
 */
async function waitFor(fn, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe('Exponential backoff retries + Redis delay ZSET + DLQ', () => {
  it('proves exponential backoff timing across retries and records every attempt', async () => {
    /** @type {number[]} */
    const attemptTimes = [];
    const registry = new HandlerRegistry();
    registry.register('flaky_job', async (_payload, ctx) => {
      attemptTimes.push(performance.now());
      if (ctx.attempt < 3) {
        throw new JobExecutionError('DOWNSTREAM_503', `transient error on attempt ${ctx.attempt}`);
      }
      return { recoveredOn: ctx.attempt };
    });

    const created = await request(app)
      .post('/jobs')
      .set('x-api-key', apiKey)
      .send({ type: 'flaky_job', max_attempts: 3 });
    expect(created.status).toBe(202);
    const jobId = created.body.job.id;

    const relay = new OutboxRelay({ db, queue, logger, pollIntervalMs: 25 });
    const worker = new Worker({
      workerId: 'w-backoff-1',
      db,
      queue,
      registry,
      logger,
      queues: ['default'],
      concurrency: 1,
      pollIntervalMs: 25,
      retryBaseMs: 150, // attempt 1 -> 150ms, attempt 2 -> 300ms
      retryMaxMs: 2_000,
      retryJitter: false,
    });

    relay.start();
    worker.start();

    await waitFor(async () => {
      const { rows } = await db.query('SELECT status FROM jobs WHERE id = $1', [jobId]);
      return rows[0].status === 'COMPLETED' ? rows[0] : null;
    });

    await worker.stop();
    await relay.stop();

    expect(attemptTimes).toHaveLength(3);
    const gap1 = attemptTimes[1] - attemptTimes[0]; // ~150ms + small poll overhead
    const gap2 = attemptTimes[2] - attemptTimes[1]; // ~300ms + small poll overhead

    expect(gap1).toBeGreaterThanOrEqual(135);
    expect(gap2).toBeGreaterThanOrEqual(275);
    expect(gap2).toBeGreaterThan(gap1 + 80); // proves exponential increase

    const attempts = await db.query(
      'SELECT attempt_number, lease_version, status, error_code FROM job_attempts WHERE job_id = $1 ORDER BY lease_version',
      [jobId],
    );
    expect(attempts.rows).toEqual([
      { attempt_number: 1, lease_version: 1, status: 'FAILED', error_code: 'DOWNSTREAM_503' },
      { attempt_number: 2, lease_version: 2, status: 'FAILED', error_code: 'DOWNSTREAM_503' },
      { attempt_number: 3, lease_version: 3, status: 'SUCCEEDED', error_code: null },
    ]);
  });

  it('moves exhausted jobs to DEAD_LETTER + Redis DLQ, lists via GET /dlq, and requeues via POST /dlq/:id/requeue', async () => {
    let shouldFail = true;
    const registry = new HandlerRegistry();
    registry.register('poison_until_fixed', async () => {
      if (shouldFail) throw new JobExecutionError('BAD_GATEWAY', 'upstream down');
      return { fixed: true };
    });

    const created = await request(app)
      .post('/jobs')
      .set('x-api-key', apiKey)
      .send({ type: 'poison_until_fixed', max_attempts: 2 });
    const jobId = created.body.job.id;

    const relay = new OutboxRelay({ db, queue, logger, pollIntervalMs: 25 });
    const worker = new Worker({
      workerId: 'w-dlq-1',
      db,
      queue,
      registry,
      logger,
      queues: ['default'],
      concurrency: 1,
      pollIntervalMs: 25,
      retryBaseMs: 30,
      retryMaxMs: 200,
      retryJitter: false,
    });

    relay.start();
    worker.start();

    await waitFor(async () => {
      const { rows } = await db.query('SELECT status FROM jobs WHERE id = $1', [jobId]);
      if (rows[0].status !== 'DEAD_LETTER') return null;
      const score = await redis.zscore(queue.dlqKey, jobId);
      return score !== null ? rows[0] : null;
    });

    // Verify job is in Redis DLQ ZSET
    expect(await redis.zscore(queue.dlqKey, jobId)).not.toBeNull();

    // GET /dlq lists the dead job
    const dlqList = await request(app).get('/dlq').set('x-api-key', apiKey);
    expect(dlqList.status).toBe(200);
    expect(dlqList.body.jobs.some((j) => j.id === jobId && j.status === 'DEAD_LETTER')).toBe(true);

    // Fix downstream bug & requeue via POST /dlq/:id/requeue
    shouldFail = false;
    const requeued = await request(app).post(`/dlq/${jobId}/requeue`).set('x-api-key', apiKey);
    expect(requeued.status).toBe(202);
    expect(requeued.body.job.replay_count).toBe(1);
    expect(await redis.zscore(queue.dlqKey, jobId)).toBeNull();

    // Requeued job now succeeds!
    const completed = await waitFor(async () => {
      const { rows } = await db.query('SELECT * FROM jobs WHERE id = $1', [jobId]);
      return rows[0].status === 'COMPLETED' ? rows[0] : null;
    });

    await worker.stop();
    await relay.stop();

    expect(completed.result).toEqual({ fixed: true });
    expect(completed.replay_count).toBe(1);

    // All 3 attempts (2 before DLQ + 1 after requeue) are preserved in job_attempts
    const attempts = await db.query(
      'SELECT attempt_number, lease_version, status FROM job_attempts WHERE job_id = $1 ORDER BY lease_version',
      [jobId],
    );
    expect(attempts.rows).toEqual([
      { attempt_number: 1, lease_version: 1, status: 'FAILED' },
      { attempt_number: 2, lease_version: 2, status: 'FAILED' },
      { attempt_number: 1, lease_version: 3, status: 'SUCCEEDED' },
    ]);

    // Cannot requeue a COMPLETED job -> 409
    const badRequeue = await request(app).post(`/dlq/${jobId}/requeue`).set('x-api-key', apiKey);
    expect(badRequeue.status).toBe(409);
    expect(badRequeue.body.error.code).toBe('JOB_NOT_DEAD');
  });
});
