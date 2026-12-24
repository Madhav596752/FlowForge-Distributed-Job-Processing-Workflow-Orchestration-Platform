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
  TokenBucketRateLimiter,
  withTransaction,
} from '@flowforge/shared';
import { createApp } from '../../api/src/app.js';
import { createTestDatabase, repoMigrationsDir } from '../../shared/test/helpers/test-db.js';
import { HandlerRegistry } from '../src/handlers/registry.js';
import { Worker } from '../src/worker.js';

const logger = createLogger({ service: 'prio-limits-test', level: 'silent' });
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const redisPrefix = `ff-plim-${randomUUID().slice(0, 8)}`;

/** @type {import('../../shared/test/helpers/test-db.js').TestDatabase} */
let testDb;
/** @type {import('@flowforge/shared').DbPool} */
let db;
/** @type {import('ioredis').Redis} */
let redis;
/** @type {RedisQueue} */
let queue;

/** @param {string} slug */
async function createTenantWithKey(slug) {
  const { rows } = await db.query('INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id', [slug, slug]);
  const tenantId = rows[0].id;
  const prefix = randomBytes(6).toString('hex');
  const secret = randomBytes(24).toString('base64url');
  const apiKey = `ff_${prefix}_${secret}`;
  const keyHash = createHash('sha256').update(apiKey, 'utf8').digest();
  await db.query(
    `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, scopes)
     VALUES ($1, 'k', $2, $3, ARRAY['jobs:read', 'jobs:write'])`,
    [tenantId, prefix, keyHash],
  );
  return { tenantId, apiKey };
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  await new Migrator({ connectionString: testDb.url, migrationsDir: repoMigrationsDir, logger }).up();
  db = createDbPool({ connectionString: testDb.url, max: 10, applicationName: 'ff-plim-int', logger });
  redis = createRedis({ url: redisUrl, connectionName: 'ff-plim-int', logger });
  await redis.connect();
  queue = new RedisQueue(redis, { keyPrefix: redisPrefix });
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

describe('Priority queues, per-type concurrency limits & Redis token-bucket rate limiter', () => {
  it('enforces per-job-type concurrency limit without blocking other job types', async () => {
    const { tenantId } = await createTenantWithKey(`t-lim-${randomUUID().slice(0, 8)}`);

    let activeReports = 0;
    let maxObservedReports = 0;
    /** @type {string[]} */
    const finishedOrder = [];

    const registry = new HandlerRegistry();
    registry.register('generate_report', async () => {
      activeReports += 1;
      maxObservedReports = Math.max(maxObservedReports, activeReports);
      await new Promise((r) => setTimeout(r, 90));
      activeReports -= 1;
      finishedOrder.push('generate_report');
      return { ok: true };
    });
    registry.register('send_email', async () => {
      await new Promise((r) => setTimeout(r, 15));
      finishedOrder.push('send_email');
      return { ok: true };
    });

    await withTransaction(db, async (client) => {
      for (let i = 0; i < 5; i += 1) {
        const { rows } = await client.query(
          `INSERT INTO jobs (tenant_id, queue, type) VALUES ($1, 'default', 'generate_report') RETURNING id`,
          [tenantId],
        );
        await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [rows[0].id]);
      }
      for (let i = 0; i < 3; i += 1) {
        const { rows } = await client.query(
          `INSERT INTO jobs (tenant_id, queue, type) VALUES ($1, 'default', 'send_email') RETURNING id`,
          [tenantId],
        );
        await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [rows[0].id]);
      }
    });

    const relay = new OutboxRelay({ db, queue, logger, pollIntervalMs: 20 });
    await relay.tick();

    const worker = new Worker({
      workerId: 'w-type-lim',
      db,
      queue,
      registry,
      logger,
      queues: ['default'],
      concurrency: 6,
      pollIntervalMs: 20,
      typeConcurrencyLimits: { generate_report: 2 },
    });
    worker.start();

    const deadline = Date.now() + 8_000;
    while (finishedOrder.length < 8 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await worker.stop();

    expect(finishedOrder).toHaveLength(8);
    expect(maxObservedReports).toBeLessThanOrEqual(2);
    // send_email jobs should finish early without waiting for all 5 heavy reports
    expect(finishedOrder.slice(0, 5).filter((t) => t === 'send_email').length).toBeGreaterThanOrEqual(2);
  });

  it('prevents starvation: low-priority jobs still progress under continuous high-priority load', async () => {
    const { tenantId } = await createTenantWithKey(`t-starve-${randomUUID().slice(0, 8)}`);
    /** @type {string[]} */
    const done = [];

    const registry = new HandlerRegistry();
    registry.register('t_task', async (payload) => {
      await new Promise((r) => setTimeout(r, 10));
      done.push(String(payload.p));
      return { ok: true };
    });

    await withTransaction(db, async (client) => {
      for (let i = 0; i < 15; i += 1) {
        const { rows } = await client.query(
          `INSERT INTO jobs (tenant_id, queue, type, priority, payload) VALUES ($1, 'default', 't_task', 'high', '{"p":"high"}'::jsonb) RETURNING id`,
          [tenantId],
        );
        await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [rows[0].id]);
      }
      for (let i = 0; i < 5; i += 1) {
        const { rows } = await client.query(
          `INSERT INTO jobs (tenant_id, queue, type, priority, payload) VALUES ($1, 'default', 't_task', 'low', '{"p":"low"}'::jsonb) RETURNING id`,
          [tenantId],
        );
        await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [rows[0].id]);
      }
    });

    await new OutboxRelay({ db, queue, logger }).tick();

    const worker = new Worker({
      workerId: 'w-starve',
      db,
      queue,
      registry,
      logger,
      queues: ['default'],
      concurrency: 1,
      pollIntervalMs: 10,
    });
    worker.start();

    const deadline = Date.now() + 8_000;
    while (done.length < 20 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await worker.stop();

    expect(done).toHaveLength(20);
    // Because of 5:3:2 rotation, at least one low job ran BEFORE all 15 high jobs finished!
    const firstLowIndex = done.indexOf('low');
    expect(firstLowIndex).toBeGreaterThan(-1);
    expect(firstLowIndex).toBeLessThan(15);
  });

  it('enforces per-tenant Redis token-bucket rate limiting with 429 and Retry-After', async () => {
    const tenantA = await createTenantWithKey(`t-rl-a-${randomUUID().slice(0, 8)}`);
    const tenantB = await createTenantWithKey(`t-rl-b-${randomUUID().slice(0, 8)}`);

    const rateLimiter = new TokenBucketRateLimiter(redis, {
      capacity: 3,
      refillRatePerSec: 2, // 1 token every 500ms (immune to CI CPU jitter during burst)
      keyPrefix: `${redisPrefix}:rl`,
    });

    const app = createApp({
      logger,
      db,
      queue,
      rateLimiter,
      checkReadiness: () => checkReadiness({ postgres: () => db.query('SELECT 1').then(() => undefined) }),
      isShuttingDown: () => false,
    });

    // Burst of 3 succeeds for Tenant A
    for (let expectedRem = 2; expectedRem >= 0; expectedRem -= 1) {
      const res = await request(app).post('/jobs').set('x-api-key', tenantA.apiKey).send({ type: 'send_email' });
      expect(res.status).toBe(202);
      expect(res.headers['x-ratelimit-limit']).toBe('3');
      expect(res.headers['x-ratelimit-remaining']).toBe(String(expectedRem));
    }

    // 4th immediate request is rate-limited (429)
    const limited = await request(app).post('/jobs').set('x-api-key', tenantA.apiKey).send({ type: 'send_email' });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Tenant B has its own independent bucket -> 202
    const tenantBRes = await request(app).post('/jobs').set('x-api-key', tenantB.apiKey).send({ type: 'send_email' });
    expect(tenantBRes.status).toBe(202);

    // Wait 550ms for >=1 token to refill -> Tenant A succeeds again
    await new Promise((r) => setTimeout(r, 550));
    const recovered = await request(app).post('/jobs').set('x-api-key', tenantA.apiKey).send({ type: 'send_email' });
    expect(recovered.status).toBe(202);
  });
});
