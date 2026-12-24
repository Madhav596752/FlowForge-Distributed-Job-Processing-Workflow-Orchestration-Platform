import { createHash, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkReadiness,
  createDbPool,
  createLogger,
  createMetrics,
  createRedis,
  Migrator,
  RedisQueue,
} from '@flowforge/shared';
import { createApp } from '../src/app.js';
import { createTestDatabase, repoMigrationsDir } from '../../shared/test/helpers/test-db.js';

const logger = createLogger({ service: 'metrics-int-test', level: 'silent' });
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const redisPrefix = `ff-met-${randomUUID().slice(0, 8)}`;

/** @type {import('../../shared/test/helpers/test-db.js').TestDatabase} */
let testDb;
/** @type {import('@flowforge/shared').DbPool} */
let db;
/** @type {import('ioredis').Redis} */
let redis;
/** @type {import('express').Express} */
let app;
/** @type {string} */
let apiKey;

beforeAll(async () => {
  testDb = await createTestDatabase();
  await new Migrator({ connectionString: testDb.url, migrationsDir: repoMigrationsDir, logger }).up();
  db = createDbPool({ connectionString: testDb.url, max: 6, applicationName: 'ff-met-int', logger });
  redis = createRedis({ url: redisUrl, connectionName: 'ff-met-int', logger });
  await redis.connect();

  const slug = `met-${randomUUID().slice(0, 8)}`;
  const { rows } = await db.query('INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id', [slug, slug]);
  const tenantId = rows[0].id;
  const prefix = randomBytes(6).toString('hex');
  const secret = randomBytes(24).toString('base64url');
  apiKey = `ff_${prefix}_${secret}`;
  const keyHash = createHash('sha256').update(apiKey, 'utf8').digest();
  await db.query(
    `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, scopes)
     VALUES ($1, 'k', $2, $3, ARRAY['jobs:read', 'jobs:write'])`,
    [tenantId, prefix, keyHash],
  );

  app = createApp({
    logger,
    db,
    redis,
    queue: new RedisQueue(redis, { keyPrefix: redisPrefix }),
    metrics: createMetrics('api-int'),
    checkReadiness: () => checkReadiness({ postgres: () => db.query('SELECT 1').then(() => undefined) }),
    isShuttingDown: () => false,
  });
});

afterAll(async () => {
  await redis?.quit();
  await db?.end();
  await testDb?.drop();
});

describe('Prometheus /metrics & correlation_id propagation', () => {
  it('propagates x-request-id into jobs.correlation_id and exposes Prometheus /metrics', async () => {
    const traceId = `req-trace-${randomUUID().slice(0, 8)}`;
    const created = await request(app)
      .post('/jobs')
      .set('x-api-key', apiKey)
      .set('x-request-id', traceId)
      .send({ type: 'send_email', queue: 'emails', priority: 'high' });

    expect(created.status).toBe(202);
    expect(created.headers['x-request-id']).toBe(traceId);
    expect(created.body.job.correlation_id).toBe(traceId);

    const metricsRes = await request(app).get('/metrics');
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers['content-type']).toContain('text/plain');
    expect(metricsRes.text).toContain('flowforge_jobs_enqueued_total{');
    expect(metricsRes.text).toContain('flowforge_queue_depth{');
    expect(metricsRes.text).toContain('flowforge_active_workers{service="api-int"}');
    expect(metricsRes.text).toContain('flowforge_http_requests_total{');
  });
});
