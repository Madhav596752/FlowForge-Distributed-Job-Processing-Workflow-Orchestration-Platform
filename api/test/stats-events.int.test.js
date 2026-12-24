import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkReadiness, createDbPool, createLogger, createRedis, Migrator, RedisQueue } from '@flowforge/shared';
import { createApp } from '../src/app.js';
import { createTestDatabase, repoMigrationsDir } from '../../shared/test/helpers/test-db.js';

const logger = createLogger({ service: 'stats-events-test', level: 'silent' });
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const redisPrefix = `ff-sse-${randomUUID().slice(0, 8)}`;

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
  db = createDbPool({ connectionString: testDb.url, max: 6, applicationName: 'ff-sse-int', logger });
  redis = createRedis({ url: redisUrl, connectionName: 'ff-sse-int', logger });
  await redis.connect();

  const slug = `sse-${randomUUID().slice(0, 8)}`;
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
    checkReadiness: () => checkReadiness({ postgres: () => db.query('SELECT 1').then(() => undefined) }),
    isShuttingDown: () => false,
  });
});

afterAll(async () => {
  await redis?.quit();
  await db?.end();
  await testDb?.drop();
});

describe('Overview stats, SSE /events, sorting & bulk actions', () => {
  it('returns /stats/overview KPIs, 60-min timeseries, breakdown & recent activity', async () => {
    await request(app).post('/jobs').set('x-api-key', apiKey).send({ type: 'send_email', priority: 'high' });
    await request(app).post('/jobs').set('x-api-key', apiKey).send({ type: 'generate_report', priority: 'low' });

    const res = await request(app).get('/stats/overview').set('x-api-key', apiKey);
    expect(res.status).toBe(200);
    expect(res.body.kpis.queueDepth).toBeGreaterThanOrEqual(2);
    expect(res.body.kpis.successRate).toBe(100);
    expect(res.body.timeseries).toHaveLength(60);
    expect(res.body.recentActivity.length).toBeGreaterThanOrEqual(2);
  });

  it('supports sorting and bulk cancel/retry on /jobs', async () => {
    const r1 = await request(app).post('/jobs').set('x-api-key', apiKey).send({ type: 'send_email', priority: 'low' });
    const r2 = await request(app).post('/jobs').set('x-api-key', apiKey).send({ type: 'send_email', priority: 'high' });

    const sorted = await request(app).get('/jobs?sort_by=priority&sort_dir=desc&limit=5').set('x-api-key', apiKey);
    expect(sorted.status).toBe(200);
    expect(sorted.body.jobs[0].priority).toBe('high');

    // Bulk cancel
    const bulkCancel = await request(app)
      .post('/jobs/bulk')
      .set('x-api-key', apiKey)
      .send({ action: 'cancel', ids: [r1.body.job.id, r2.body.job.id] });
    expect(bulkCancel.status).toBe(200);
    expect(bulkCancel.body.updated).toBe(2);

    // Move one to DEAD_LETTER and test bulk retry
    await db.query(`UPDATE jobs SET status = 'DEAD_LETTER', finished_at = now() WHERE id = $1`, [r1.body.job.id]);
    const bulkRetry = await request(app)
      .post('/jobs/bulk')
      .set('x-api-key', apiKey)
      .send({ action: 'retry', ids: [r1.body.job.id, r2.body.job.id] });
    expect(bulkRetry.status).toBe(200);
    expect(bulkRetry.body.updated).toBe(1);
    expect(bulkRetry.body.skipped).toBe(1);
  });

  it('streams initial connected + snapshot SSE events on GET /events', async () => {
    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = /** @type {import('net').AddressInfo} */ (server.address());

    const ac = new AbortController();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/events`, {
        headers: { 'X-API-Key': apiKey },
        signal: ac.signal,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (!buf.includes('event: snapshot') && buf.length < 16_384) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      expect(buf).toContain('event: connected');
      expect(buf).toContain('event: snapshot');
    } finally {
      ac.abort();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('returns /workers with live Redis heartbeats, /schedules/preview, and /jobs/demo-load', async () => {
    const q = new RedisQueue(redis, { keyPrefix: redisPrefix });
    await q.heartbeatWorker({ workerId: 'w-live-1', activeJobs: 1, concurrency: 10 });

    const workersRes = await request(app).get('/workers').set('x-api-key', apiKey);
    expect(workersRes.status).toBe(200);
    expect(workersRes.body.workers.some((w) => w.workerId === 'w-live-1' && w.alive === true)).toBe(true);

    const preview = await request(app)
      .post('/schedules/preview')
      .set('x-api-key', apiKey)
      .send({ cron_expr: '0 9 * * 1', timezone: 'Asia/Kolkata' });
    expect(preview.status).toBe(200);
    expect(preview.body.description).toBe('Every Monday at 09:00');
    expect(preview.body.next_runs).toHaveLength(5);

    const loadRes = await request(app)
      .post('/jobs/demo-load')
      .set('x-api-key', apiKey)
      .send({ count: 25, failure_rate: 0.1 });
    expect(loadRes.status).toBe(202);
    expect(loadRes.body.created).toBe(25);
  });
});
