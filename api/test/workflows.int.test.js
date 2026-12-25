import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDbPool,
  createLogger,
  createRedis,
  Migrator,
  mintDevApiKey,
  OutboxRelay,
  RedisQueue,
} from '@flowforge/shared';
import { createTestDatabase, repoMigrationsDir } from '../../shared/test/helpers/test-db.js';
import { createDefaultRegistry } from '../../worker/src/handlers/sample-handlers.js';
import { Worker } from '../../worker/src/worker.js';
import { createApp } from '../src/app.js';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const redisPrefix = `ff-wf-${randomUUID().slice(0, 8)}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('Workflows (DAG) API + Worker execution', () => {
  const logger = createLogger({ service: 'workflows-test', level: 'silent' });
  /** @type {import('../../shared/test/helpers/test-db.js').TestDatabase} */
  let testDb;
  /** @type {import('@flowforge/shared').DbPool} */
  let db;
  /** @type {import('ioredis').Redis} */
  let redis;
  /** @type {import('express').Express} */
  let app;
  /** @type {string} */
  let tenantId;
  /** @type {string} */
  let apiKey;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await new Migrator({
      connectionString: testDb.url,
      migrationsDir: repoMigrationsDir,
      logger,
    }).up();
    db = createDbPool({
      connectionString: testDb.url,
      max: 10,
      applicationName: 'flowforge-workflows-test',
      logger,
    });

    redis = createRedis({ url: redisUrl, connectionName: 'flowforge-workflows-test', logger });
    await redis.connect();

    const slug = `wf-test-${randomUUID().slice(0, 8)}`;
    const { rows } = await db.query(`INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id`, [
      slug,
      'Workflow Test Tenant',
    ]);
    tenantId = rows[0].id;
    const minted = await mintDevApiKey(db, {
      tenantId,
      name: 'wf-key',
      scopes: ['jobs:read', 'jobs:write'],
    });
    apiKey = minted.rawKey;

    app = createApp({
      logger,
      db,
      redis,
      queue: new RedisQueue(redis, { keyPrefix: redisPrefix }),
      checkReadiness: async () => ({ ready: true, checks: {} }),
    });
  });

  beforeEach(async () => {
    await db.query('DELETE FROM workflows WHERE tenant_id = $1', [tenantId]);
    await db.query('DELETE FROM jobs WHERE tenant_id = $1', [tenantId]);
    const keys = await redis.keys(`${redisPrefix}:*`);
    if (keys.length > 0) await redis.del(...keys);
  });

  afterAll(async () => {
    try {
      if (redis) {
        if (redis.status === 'ready') {
          const keys = await redis.keys(`${redisPrefix}:*`);
          if (keys.length > 0) await redis.del(...keys);
          await redis.quit();
        } else {
          redis.disconnect();
        }
      }
    } catch {
      redis?.disconnect();
    }
    try {
      await db?.end();
    } catch {
      // ignore pool teardown errors during partial init failure
    }
    try {
      await testDb?.drop();
    } catch {
      // ignore drop errors if database was not created
    }
  });

  it('rejects cyclic workflows with 400 VALIDATION_ERROR', async () => {
    const res = await request(app)
      .post('/workflows')
      .set('X-API-Key', apiKey)
      .send({
        name: 'Bad Cycle',
        steps: [
          { key: 'a', type: 'send_email', depends_on: ['c'] },
          { key: 'b', type: 'send_email', depends_on: ['a'] },
          { key: 'c', type: 'send_email', depends_on: ['b'] },
        ],
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toMatch(/Cycle detected/i);
  });

  it('executes diamond DAG in dependency order and marks workflow COMPLETED', async () => {
    const createRes = await request(app)
      .post('/workflows')
      .set('X-API-Key', apiKey)
      .send({
        name: 'Diamond ETL',
        steps: [
          { key: 'extract', type: 'generate_report', payload: { durationMs: 30 } },
          { key: 't1', type: 'resize_image', depends_on: ['extract'], payload: { durationMs: 30 } },
          { key: 't2', type: 'resize_image', depends_on: ['extract'], payload: { durationMs: 30 } },
          { key: 'load', type: 'send_email', depends_on: ['t1', 't2'], payload: { durationMs: 20 } },
        ],
      });

    expect(createRes.status).toBe(201);
    const workflowId = createRes.body.workflow.id;
    expect(createRes.body.jobs).toHaveLength(4);
    expect(createRes.body.edges).toHaveLength(4);

    const queue = new RedisQueue(redis, { keyPrefix: redisPrefix });
    const relay = new OutboxRelay({ db, queue, logger, pollIntervalMs: 20 });
    const worker = new Worker({
      workerId: `wf-worker-${randomUUID().slice(0, 6)}`,
      db,
      queue,
      registry: createDefaultRegistry({ defaultDurationMs: 20, defaultFailureRate: 0 }),
      logger,
      queues: ['default'],
      concurrency: 4,
      pollIntervalMs: 20,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
    });

    relay.start();
    worker.start();
    try {
      const deadline = Date.now() + 10_000;
      let detail;
      while (Date.now() < deadline) {
        const res = await request(app).get(`/workflows/${workflowId}`).set('X-API-Key', apiKey);
        detail = res.body;
        if (detail.workflow.status === 'COMPLETED') break;
        await sleep(50);
      }

      expect(detail.workflow.status).toBe('COMPLETED');
      const byKey = new Map(detail.nodes.map((n) => [n.step_key, n]));
      expect(byKey.get('extract').status).toBe('COMPLETED');
      expect(byKey.get('t1').status).toBe('COMPLETED');
      expect(byKey.get('t2').status).toBe('COMPLETED');
      expect(byKey.get('load').status).toBe('COMPLETED');

      // Dependents started strictly after their parents finished
      expect(new Date(byKey.get('t1').started_at).getTime()).toBeGreaterThanOrEqual(
        new Date(byKey.get('extract').finished_at).getTime() - 5,
      );
      expect(new Date(byKey.get('load').started_at).getTime()).toBeGreaterThanOrEqual(
        Math.max(
          new Date(byKey.get('t1').finished_at).getTime(),
          new Date(byKey.get('t2').finished_at).getTime(),
        ) - 5,
      );
    } finally {
      await worker.stop();
      await relay.stop();
    }
  });

  it('cancels all downstream dependents if a parent dies (DEAD_LETTER)', async () => {
    const createRes = await request(app)
      .post('/workflows')
      .set('X-API-Key', apiKey)
      .send({
        name: 'Failing Parent Cascade',
        steps: [
          {
            key: 'root',
            type: 'generate_report',
            max_attempts: 1,
            payload: { durationMs: 20, failureRate: 1 },
          },
          { key: 'child', type: 'send_email', depends_on: ['root'] },
          { key: 'grandchild', type: 'resize_image', depends_on: ['child'] },
        ],
      });

    expect(createRes.status).toBe(201);
    const workflowId = createRes.body.workflow.id;

    const queue = new RedisQueue(redis, { keyPrefix: redisPrefix });
    const relay = new OutboxRelay({ db, queue, logger, pollIntervalMs: 20 });
    const worker = new Worker({
      workerId: `wf-fail-worker-${randomUUID().slice(0, 6)}`,
      db,
      queue,
      registry: createDefaultRegistry({ defaultDurationMs: 20, defaultFailureRate: 0 }),
      logger,
      queues: ['default'],
      concurrency: 2,
      pollIntervalMs: 20,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
    });

    relay.start();
    worker.start();
    try {
      const deadline = Date.now() + 10_000;
      let detail;
      while (Date.now() < deadline) {
        const res = await request(app).get(`/workflows/${workflowId}`).set('X-API-Key', apiKey);
        detail = res.body;
        if (detail.workflow.status === 'FAILED') break;
        await sleep(50);
      }

      expect(detail.workflow.status).toBe('FAILED');
      const byKey = new Map(detail.nodes.map((n) => [n.step_key, n]));
      expect(byKey.get('root').status).toBe('DEAD_LETTER');
      expect(byKey.get('child').status).toBe('CANCELLED');
      expect(byKey.get('grandchild').status).toBe('CANCELLED');
    } finally {
      await worker.stop();
      await relay.stop();
    }
  });
});
