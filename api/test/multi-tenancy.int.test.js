import { createHash, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkReadiness,
  createDbPool,
  createLogger,
  createRedis,
  Migrator,
  RedisQueue,
  TokenBucketRateLimiter,
} from '@flowforge/shared';
import { createApp } from '../src/app.js';
import { createTestDatabase, repoMigrationsDir } from '../../shared/test/helpers/test-db.js';

const logger = createLogger({ service: 'multitenancy-int-test', level: 'silent' });
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const redisPrefix = `ff-mt-${randomUUID().slice(0, 8)}`;

/** @type {import('../../shared/test/helpers/test-db.js').TestDatabase} */
let testDb;
/** @type {import('@flowforge/shared').DbPool} */
let db;
/** @type {import('ioredis').Redis} */
let redis;
/** @type {import('express').Express} */
let app;

/**
 * @param {{ maxQueuedJobs?: number, rateLimitCapacity?: number }} [opts]
 * @returns {Promise<{ tenantId: string, apiKey: string }>}
 */
async function createTenant(opts = {}) {
  const slug = `mt-${randomUUID().slice(0, 8)}`;
  const { rows } = await db.query(
    `INSERT INTO tenants (slug, name, max_queued_jobs, rate_limit_capacity, rate_limit_refill_per_sec)
     VALUES ($1, $2, $3, $4, 1)
     RETURNING id`,
    [slug, `Tenant ${slug}`, opts.maxQueuedJobs ?? 10_000, opts.rateLimitCapacity ?? null],
  );
  const tenantId = rows[0].id;

  const prefix = randomBytes(6).toString('hex');
  const secret = randomBytes(24).toString('base64url');
  const apiKey = `ff_${prefix}_${secret}`;
  const keyHash = createHash('sha256').update(apiKey, 'utf8').digest();

  await db.query(
    `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, scopes)
     VALUES ($1, 'root-key', $2, $3, ARRAY['jobs:read', 'jobs:write', 'keys:manage'])`,
    [tenantId, prefix, keyHash],
  );

  return { tenantId, apiKey };
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  await new Migrator({ connectionString: testDb.url, migrationsDir: repoMigrationsDir, logger }).up();
  db = createDbPool({ connectionString: testDb.url, max: 10, applicationName: 'ff-mt-int', logger });
  redis = createRedis({ url: redisUrl, connectionName: 'ff-mt-int', logger });
  await redis.connect();

  app = createApp({
    logger,
    db,
    queue: new RedisQueue(redis, { keyPrefix: redisPrefix }),
    rateLimiter: new TokenBucketRateLimiter(redis, {
      capacity: 100,
      refillRatePerSec: 50,
      keyPrefix: `${redisPrefix}:rl`,
    }),
    bodyLimit: '2kb',
    checkReadiness: () => checkReadiness({ postgres: () => db.query('SELECT 1').then(() => undefined) }),
    isShuttingDown: () => false,
  });
});

afterAll(async () => {
  const keys = await redis.keys(`${redisPrefix}:*`);
  if (keys.length > 0) await redis.del(...keys);
  await redis?.quit();
  await db?.end();
  await testDb?.drop();
});

describe('Multi-tenancy isolation, security headers, quotas & audit logs', () => {
  it('proves Tenant A can never read or mutate Tenant B jobs, DLQ, schedules, keys, or audit logs', async () => {
    const tenantA = await createTenant();
    const tenantB = await createTenant();

    // Tenant B creates a job, a dead job, a schedule, and a secondary API key
    const jobRes = await request(app)
      .post('/jobs')
      .set('x-api-key', tenantB.apiKey)
      .send({ type: 'send_email', payload: { secret: 'tenant-b-only' } });
    expect(jobRes.status).toBe(202);
    const bJobId = jobRes.body.job.id;

    const deadRes = await request(app).post('/jobs').set('x-api-key', tenantB.apiKey).send({ type: 'send_email' });
    const bDeadId = deadRes.body.job.id;
    await db.query(`UPDATE jobs SET status = 'DEAD_LETTER', finished_at = now() WHERE id = $1`, [bDeadId]);

    const schedRes = await request(app)
      .post('/schedules')
      .set('x-api-key', tenantB.apiKey)
      .send({ name: 'b-cron', job_type: 'send_email', cron_expr: '0 * * * *' });
    expect(schedRes.status).toBe(201);
    const bSchedId = schedRes.body.schedule.id;

    const keyRes = await request(app)
      .post('/api-keys')
      .set('x-api-key', tenantB.apiKey)
      .send({ name: 'b-secondary' });
    expect(keyRes.status).toBe(201);
    const bKeyId = keyRes.body.api_key.id;

    // Tenant A tries to list or access ANY of Tenant B's resources
    const aJobs = await request(app).get('/jobs').set('x-api-key', tenantA.apiKey);
    expect(aJobs.body.jobs).toEqual([]);

    expect((await request(app).get(`/jobs/${bJobId}`).set('x-api-key', tenantA.apiKey)).status).toBe(404);
    expect((await request(app).post(`/jobs/${bJobId}/cancel`).set('x-api-key', tenantA.apiKey)).status).toBe(404);

    const aDlq = await request(app).get('/dlq').set('x-api-key', tenantA.apiKey);
    expect(aDlq.body.jobs).toEqual([]);
    expect((await request(app).post(`/dlq/${bDeadId}/requeue`).set('x-api-key', tenantA.apiKey)).status).toBe(404);

    const aScheds = await request(app).get('/schedules').set('x-api-key', tenantA.apiKey);
    expect(aScheds.body.schedules).toEqual([]);
    expect((await request(app).get(`/schedules/${bSchedId}`).set('x-api-key', tenantA.apiKey)).status).toBe(404);

    expect((await request(app).post(`/api-keys/${bKeyId}/revoke`).set('x-api-key', tenantA.apiKey)).status).toBe(404);

    const aAudits = await request(app).get('/audit-logs').set('x-api-key', tenantA.apiKey);
    expect(aAudits.body.audit_logs).toEqual([]);
  });

  it('stores API keys hashed, supports creation/revocation, and records audit logs', async () => {
    const tenant = await createTenant();

    const created = await request(app)
      .post('/api-keys')
      .set('x-api-key', tenant.apiKey)
      .send({ name: 'ci-runner', scopes: ['jobs:read', 'jobs:write'] });
    expect(created.status).toBe(201);
    expect(created.body.raw_key).toMatch(/^ff_[a-f0-9]{12}_/);
    expect(created.body.api_key.key_hash).toBeUndefined();

    // Verify DB stores SHA-256 hash, never raw_key
    const { rows } = await db.query('SELECT key_hash FROM api_keys WHERE id = $1', [created.body.api_key.id]);
    const expectedHash = createHash('sha256').update(created.body.raw_key, 'utf8').digest();
    expect(Buffer.compare(rows[0].key_hash, expectedHash)).toBe(0);

    // New key works
    const okRes = await request(app)
      .post('/jobs')
      .set('x-api-key', created.body.raw_key)
      .send({ type: 'send_email' });
    expect(okRes.status).toBe(202);

    // Revoke key
    const revoked = await request(app)
      .post(`/api-keys/${created.body.api_key.id}/revoke`)
      .set('x-api-key', tenant.apiKey);
    expect(revoked.status).toBe(200);
    expect(revoked.body.api_key.revoked_at).not.toBeNull();

    // Revoked key is rejected immediately
    const denied = await request(app)
      .post('/jobs')
      .set('x-api-key', created.body.raw_key)
      .send({ type: 'send_email' });
    expect(denied.status).toBe(401);

    // Audit log captured both API_KEY_CREATED and API_KEY_REVOKED
    const logs = await request(app).get('/audit-logs').set('x-api-key', tenant.apiKey);
    expect(logs.status).toBe(200);
    expect(logs.body.audit_logs.map((l) => l.action)).toEqual(['API_KEY_REVOKED', 'API_KEY_CREATED']);
  });

  it('enforces per-tenant queued job quotas and per-tenant rate limit overrides', async () => {
    const capped = await createTenant({ maxQueuedJobs: 2, rateLimitCapacity: 2 });

    const r1 = await request(app)
      .post('/jobs')
      .set('x-api-key', capped.apiKey)
      .set('Idempotency-Key', 'q-1')
      .send({ type: 'send_email' });
    expect(r1.status).toBe(202);

    const r2 = await request(app).post('/jobs').set('x-api-key', capped.apiKey).send({ type: 'send_email' });
    expect(r2.status).toBe(202);

    // 3rd request hits per-tenant rate limit (capacity 2)
    const rateLimited = await request(app).get('/jobs').set('x-api-key', capped.apiKey);
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.body.error.code).toBe('RATE_LIMITED');

    // Wait 1.1s for 1 token refill, then test queued job quota (2/2 active)
    await new Promise((r) => setTimeout(r, 1_100));
    const quotaHit = await request(app).post('/jobs').set('x-api-key', capped.apiKey).send({ type: 'send_email' });
    expect(quotaHit.status).toBe(429);
    expect(quotaHit.body.error.code).toBe('TENANT_QUOTA_EXCEEDED');
  });

  it('applies helmet security headers and enforces body size limits (413)', async () => {
    const tenant = await createTenant();

    const health = await request(app).get('/health');
    expect(health.headers['x-content-type-options']).toBe('nosniff');
    expect(health.headers['x-powered-by']).toBeUndefined();

    const hugePayload = 'x'.repeat(4_000); // > 2kb limit
    const tooBig = await request(app)
      .post('/jobs')
      .set('x-api-key', tenant.apiKey)
      .send({ type: 'send_email', payload: { data: hugePayload } });
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});
