import { createHash, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  checkReadiness,
  createDbPool,
  createLogger,
  createRedis,
  Migrator,
  RedisQueue,
} from '@flowforge/shared';
import { createApp } from '../../api/src/app.js';
import { createTestDatabase, repoMigrationsDir } from '../../shared/test/helpers/test-db.js';
import { Scheduler } from '../src/scheduler.js';

const logger = createLogger({ service: 'scheduler-int-test', level: 'silent' });
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const redisPrefix = `ff-sched-${randomUUID().slice(0, 8)}`;

/** @type {import('../../shared/test/helpers/test-db.js').TestDatabase} */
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
let tenantId;
/** @type {string} */
let apiKey;

beforeAll(async () => {
  testDb = await createTestDatabase();
  await new Migrator({ connectionString: testDb.url, migrationsDir: repoMigrationsDir, logger }).up();
  db = createDbPool({ connectionString: testDb.url, max: 10, applicationName: 'ff-sched-int', logger });
  redis = createRedis({ url: redisUrl, connectionName: 'ff-sched-int', logger });
  await redis.connect();
  queue = new RedisQueue(redis, { keyPrefix: redisPrefix });

  const slug = `sched-t-${randomUUID().slice(0, 8)}`;
  const { rows } = await db.query('INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id', [
    slug,
    'Scheduler Test',
  ]);
  tenantId = rows[0].id;

  const prefix = randomBytes(6).toString('hex');
  const secret = randomBytes(24).toString('base64url');
  apiKey = `ff_${prefix}_${secret}`;
  const keyHash = createHash('sha256').update(apiKey, 'utf8').digest();
  await db.query(
    `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, scopes)
     VALUES ($1, 'sched-key', $2, $3, ARRAY['jobs:read', 'jobs:write'])`,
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
  await db.query('DELETE FROM jobs WHERE tenant_id = $1', [tenantId]);
  await db.query('DELETE FROM schedules WHERE tenant_id = $1', [tenantId]);
  const keys = await redis.keys(`${redisPrefix}:*`);
  if (keys.length > 0) await redis.del(...keys);
});

afterAll(async () => {
  await redis?.quit();
  await db?.end();
  await testDb?.drop();
});

describe('Scheduler concurrency & misfire recovery', () => {
  it('double-scheduler safety: 2 concurrent scheduler instances never fire a schedule twice', async () => {
    // Seed 20 due schedules
    for (let i = 0; i < 20; i += 1) {
      await db.query(
        `INSERT INTO schedules (tenant_id, name, queue, job_type, cron_expr, next_run_at)
         VALUES ($1, $2, 'default', 'send_email', '* * * * *', now() - interval '5 seconds')`,
        [tenantId, `due-sched-${i}`],
      );
    }

    const s1 = new Scheduler({ db, queue, logger, batchSize: 10 });
    const s2 = new Scheduler({ db, queue, logger, batchSize: 10 });

    // Both schedulers tick at the exact same millisecond
    const [r1, r2] = await Promise.all([s1.tick(), s2.tick()]);
    expect(r1.fired + r2.fired).toBe(20);

    const jobsRes = await db.query('SELECT count(*)::int AS c FROM jobs WHERE tenant_id = $1', [tenantId]);
    const outboxRes = await db.query(
      'SELECT count(*)::int AS c FROM outbox_events o JOIN jobs j ON j.id = o.job_id WHERE j.tenant_id = $1',
      [tenantId],
    );
    expect(jobsRes.rows[0].c).toBe(20);
    expect(outboxRes.rows[0].c).toBe(20);

    // A follow-up tick fires nothing (next_run_at moved to the future)
    const r3 = await s1.tick();
    expect(r3.fired).toBe(0);
  });

  it('handles missed runs after downtime according to misfire_policy (skip vs run_once)', async () => {
    const threeHoursAgo = new Date(Date.now() - 3 * 3_600_000);
    await db.query(
      `INSERT INTO schedules (tenant_id, name, queue, job_type, cron_expr, misfire_policy, next_run_at)
       VALUES ($1, 'missed-skip', 'default', 'send_email', '0 * * * *', 'skip', $2),
              ($1, 'missed-run-once', 'default', 'generate_report', '0 * * * *', 'run_once', $2)`,
      [tenantId, threeHoursAgo],
    );

    const scheduler = new Scheduler({ db, queue, logger });
    const result = await scheduler.tick();
    expect(result.skipped).toBe(1);
    expect(result.fired).toBe(1);

    const { rows: jobs } = await db.query('SELECT type FROM jobs WHERE tenant_id = $1', [tenantId]);
    expect(jobs).toEqual([{ type: 'generate_report' }]);

    const { rows: scheds } = await db.query(
      'SELECT name, next_run_at > now() AS future FROM schedules WHERE tenant_id = $1 ORDER BY name',
      [tenantId],
    );
    expect(scheds).toEqual([
      { name: 'missed-run-once', future: true },
      { name: 'missed-skip', future: true },
    ]);
  });

  it('promotes due delayed jobs from Redis delayed ZSET into ready queue', async () => {
    const [sec, usec] = await redis.time();
    const redisNowMs = Number(sec) * 1000 + Math.floor(Number(usec) / 1000);
    const jobId = randomUUID();
    await queue.enqueue({
      jobId,
      queue: 'default',
      priority: 'high',
      runAt: new Date(redisNowMs + 80),
    });

    const scheduler = new Scheduler({ db, queue, logger });
    expect((await scheduler.tick()).promoted).toBe(0);

    await new Promise((r) => setTimeout(r, 120));
    expect((await scheduler.tick()).promoted).toBe(1);

    const popped = await redis.lpop(queue.readyKey('default', 'high'));
    expect(popped).toBe(jobId);
  });
});

describe('/schedules CRUD, pause/resume, and run-now API', () => {
  it('supports create, list, get, patch, pause, resume, run-now, and delete', async () => {
    // Invalid cron -> 400
    const badCron = await request(app)
      .post('/schedules')
      .set('x-api-key', apiKey)
      .send({ name: 'bad', job_type: 'send_email', cron_expr: 'nope', timezone: 'UTC' });
    expect(badCron.status).toBe(400);

    // Create valid schedule with Asia/Kolkata timezone
    const created = await request(app)
      .post('/schedules')
      .set('x-api-key', apiKey)
      .send({
        name: 'daily-digest',
        queue: 'emails',
        job_type: 'send_email',
        payload: { template: 'digest' },
        cron_expr: '0 7 * * *',
        timezone: 'Asia/Kolkata',
        misfire_policy: 'skip',
      });
    expect(created.status).toBe(201);
    const id = created.body.schedule.id;

    // Duplicate name -> 409
    const dup = await request(app)
      .post('/schedules')
      .set('x-api-key', apiKey)
      .send({ name: 'daily-digest', job_type: 'send_email', cron_expr: '0 7 * * *' });
    expect(dup.status).toBe(409);

    // List & Get
    const list = await request(app).get('/schedules').set('x-api-key', apiKey);
    expect(list.status).toBe(200);
    expect(list.body.schedules).toHaveLength(1);

    // Patch
    const patched = await request(app)
      .patch(`/schedules/${id}`)
      .set('x-api-key', apiKey)
      .send({ priority: 'high', cron_expr: '30 8 * * *' });
    expect(patched.status).toBe(200);
    expect(patched.body.schedule.priority).toBe('high');

    // Pause & Resume
    const paused = await request(app).post(`/schedules/${id}/pause`).set('x-api-key', apiKey);
    expect(paused.status).toBe(200);
    expect(paused.body.schedule.enabled).toBe(false);

    const resumed = await request(app).post(`/schedules/${id}/resume`).set('x-api-key', apiKey);
    expect(resumed.status).toBe(200);
    expect(resumed.body.schedule.enabled).toBe(true);

    // Run Now -> creates job + outbox event immediately
    const runNow = await request(app).post(`/schedules/${id}/run-now`).set('x-api-key', apiKey);
    expect(runNow.status).toBe(202);
    expect(runNow.body.job.schedule_id).toBe(id);

    const detail = await request(app).get(`/schedules/${id}`).set('x-api-key', apiKey);
    expect(detail.status).toBe(200);
    expect(detail.body.recent_jobs).toHaveLength(1);

    // Delete -> 204, job history preserved with schedule_id = NULL
    const del = await request(app).delete(`/schedules/${id}`).set('x-api-key', apiKey);
    expect(del.status).toBe(204);

    const jobAfterDelete = await db.query('SELECT schedule_id FROM jobs WHERE id = $1', [runNow.body.job.id]);
    expect(jobAfterDelete.rows[0].schedule_id).toBeNull();
  });
});
