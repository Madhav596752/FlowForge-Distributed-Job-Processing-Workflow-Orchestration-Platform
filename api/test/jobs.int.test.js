import { createHash, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkReadiness, createDbPool, createLogger, Migrator } from '@flowforge/shared';
import { createApp } from '../src/app.js';
import { createTestDatabase, repoMigrationsDir } from '../../shared/test/helpers/test-db.js';

const logger = createLogger({ service: 'api-int-test', level: 'silent' });

/** @type {import('../../shared/test/helpers/test-db.js').TestDatabase} */
let testDb;
/** @type {import('@flowforge/shared').DbPool} */
let db;
/** @type {import('express').Express} */
let app;

/**
 * Create a tenant and an active API key for tests.
 * @param {{ slug?: string, scopes?: string[] }} [options]
 * @returns {Promise<{ tenantId: string, apiKey: string }>}
 */
async function createTenantWithKey(options = {}) {
  const slug = options.slug ?? `t-${randomUUID().slice(0, 8)}`;
  const scopes = options.scopes ?? ['jobs:read', 'jobs:write'];

  const { rows: tRows } = await db.query(
    'INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id',
    [slug, `Tenant ${slug}`],
  );
  const tenantId = tRows[0].id;

  const prefix = randomBytes(6).toString('hex');
  const secret = randomBytes(24).toString('base64url');
  const apiKey = `ff_${prefix}_${secret}`;
  const keyHash = createHash('sha256').update(apiKey, 'utf8').digest();

  await db.query(
    'INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, scopes) VALUES ($1, $2, $3, $4, $5)',
    [tenantId, 'test-key', prefix, keyHash, scopes],
  );

  return { tenantId, apiKey };
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  await new Migrator({ connectionString: testDb.url, migrationsDir: repoMigrationsDir, logger }).up();
  db = createDbPool({
    connectionString: testDb.url,
    max: 10,
    applicationName: 'flowforge-api-int-test',
    logger,
  });
  app = createApp({
    logger,
    db,
    checkReadiness: () => checkReadiness({ postgres: () => db.query('SELECT 1').then(() => undefined) }),
    isShuttingDown: () => false,
  });
});

afterAll(async () => {
  await db?.end();
  await testDb?.drop();
});

describe('API authentication & tenant isolation', () => {
  it('rejects requests without an API key or with a malformed key', async () => {
    const noKey = await request(app).post('/jobs').send({ type: 'email.send' });
    expect(noKey.status).toBe(401);
    expect(noKey.body.error.code).toBe('UNAUTHORIZED');

    const badKey = await request(app).get('/jobs').set('x-api-key', 'ff_bad_key');
    expect(badKey.status).toBe(401);
  });

  it('rejects API keys missing the required scope', async () => {
    const { apiKey } = await createTenantWithKey({ scopes: ['jobs:read'] });
    const res = await request(app).post('/jobs').set('x-api-key', apiKey).send({ type: 'email.send' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('prevents one tenant from reading or cancelling another tenant job', async () => {
    const tenantA = await createTenantWithKey();
    const tenantB = await createTenantWithKey();

    const created = await request(app)
      .post('/jobs')
      .set('authorization', `Bearer ${tenantA.apiKey}`)
      .send({ type: 'invoice.generate', payload: { invoiceId: 101 } });
    expect(created.status).toBe(202);
    const jobId = created.body.job.id;

    const getOther = await request(app).get(`/jobs/${jobId}`).set('x-api-key', tenantB.apiKey);
    expect(getOther.status).toBe(404);

    const cancelOther = await request(app).post(`/jobs/${jobId}/cancel`).set('x-api-key', tenantB.apiKey);
    expect(cancelOther.status).toBe(404);
  });
});

describe('POST /jobs', () => {
  it('creates an immediate job and outbox event in one transaction', async () => {
    const { apiKey } = await createTenantWithKey();

    const res = await request(app)
      .post('/jobs')
      .set('x-api-key', apiKey)
      .send({
        queue: 'emails',
        type: 'email.welcome',
        payload: { userId: 'u_123' },
        priority: 'high',
        max_attempts: 3,
        timeout_ms: 15_000,
      });

    expect(res.status).toBe(202);
    expect(res.body.deduplicated).toBe(false);
    expect(res.body.job).toMatchObject({
      queue: 'emails',
      type: 'email.welcome',
      payload: { userId: 'u_123' },
      priority: 'high',
      status: 'PENDING',
      max_attempts: 3,
      timeout_ms: 15_000,
      attempts: 0,
      lease_version: 0,
    });

    const outbox = await db.query('SELECT event_type, published_at FROM outbox_events WHERE job_id = $1', [
      res.body.job.id,
    ]);
    expect(outbox.rowCount).toBe(1);
    expect(outbox.rows[0]).toMatchObject({ event_type: 'JOB_ENQUEUE', published_at: null });
  });

  it('creates a delayed job when run_at is specified', async () => {
    const { apiKey } = await createTenantWithKey();
    const runAt = new Date(Date.now() + 60_000).toISOString();

    const res = await request(app)
      .post('/jobs')
      .set('x-api-key', apiKey)
      .send({ type: 'reminder.send', run_at: runAt });

    expect(res.status).toBe(202);
    expect(new Date(res.body.job.run_at).getTime()).toBe(new Date(runAt).getTime());
  });

  it('validates input with zod and returns 400 with field details', async () => {
    const { apiKey } = await createTenantWithKey();

    const res = await request(app)
      .post('/jobs')
      .set('x-api-key', apiKey)
      .send({ queue: 'bad:{queue}', type: '', priority: 'urgent', max_attempts: 0 });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(res.body.error.details)).toBe(true);
    expect(res.body.error.details.length).toBeGreaterThanOrEqual(3);
  });

  it('handles sequential and concurrent double-submit Idempotency-Key safely', async () => {
    const { apiKey } = await createTenantWithKey();
    const idemKey = `order-checkout-${randomUUID()}`;
    const body = { queue: 'billing', type: 'payment.capture', payload: { orderId: 99 } };

    // Concurrent race: two identical requests arrive at the same millisecond.
    const [r1, r2] = await Promise.all([
      request(app).post('/jobs').set('x-api-key', apiKey).set('Idempotency-Key', idemKey).send(body),
      request(app).post('/jobs').set('x-api-key', apiKey).set('Idempotency-Key', idemKey).send(body),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 202]);
    expect(r1.body.job.id).toBe(r2.body.job.id);

    // Sequential retry after timeout
    const r3 = await request(app).post('/jobs').set('x-api-key', apiKey).set('Idempotency-Key', idemKey).send(body);
    expect(r3.status).toBe(200);
    expect(r3.body.deduplicated).toBe(true);
    expect(r3.body.job.id).toBe(r1.body.job.id);

    // Only ONE job row and ONE outbox event exist
    const jobsCount = await db.query('SELECT count(*)::int AS c FROM jobs WHERE id = $1', [r1.body.job.id]);
    const outboxCount = await db.query('SELECT count(*)::int AS c FROM outbox_events WHERE job_id = $1', [
      r1.body.job.id,
    ]);
    expect(jobsCount.rows[0].c).toBe(1);
    expect(outboxCount.rows[0].c).toBe(1);

    // Reusing the same key for a different job type is rejected
    const conflict = await request(app)
      .post('/jobs')
      .set('x-api-key', apiKey)
      .set('Idempotency-Key', idemKey)
      .send({ queue: 'billing', type: 'payment.refund' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
  });
});

describe('GET /jobs/:id & GET /jobs', () => {
  it('returns a job with its attempts timeline and 400/404 on bad/missing ids', async () => {
    const { apiKey } = await createTenantWithKey();
    const created = await request(app).post('/jobs').set('x-api-key', apiKey).send({ type: 'pdf.render' });
    const jobId = created.body.job.id;

    const now = new Date();
    await db.query(
      `INSERT INTO job_attempts (job_id, attempt_number, lease_version, worker_id, status, error_code, error_message, started_at, finished_at, duration_ms)
       VALUES ($1, 1, 1, 'w-1', 'FAILED', 'TIMEOUT', 'timed out', $2, $3, 500)`,
      [jobId, now, new Date(now.getTime() + 500)],
    );

    const fetched = await request(app).get(`/jobs/${jobId}`).set('x-api-key', apiKey);
    expect(fetched.status).toBe(200);
    expect(fetched.body.job.id).toBe(jobId);
    expect(fetched.body.attempts).toHaveLength(1);
    expect(fetched.body.attempts[0]).toMatchObject({ attempt_number: 1, status: 'FAILED', error_code: 'TIMEOUT' });

    const invalidId = await request(app).get('/jobs/not-a-uuid').set('x-api-key', apiKey);
    expect(invalidId.status).toBe(400);

    const missing = await request(app).get(`/jobs/${randomUUID()}`).set('x-api-key', apiKey);
    expect(missing.status).toBe(404);
  });

  it('supports filters, search, and keyset cursor pagination without skips or duplicates', async () => {
    const { apiKey } = await createTenantWithKey();

    // Create 5 jobs across types & priorities
    const createdIds = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await request(app)
        .post('/jobs')
        .set('x-api-key', apiKey)
        .send({
          queue: i % 2 === 0 ? 'emails' : 'reports',
          type: i < 4 ? `email.digest.${i}` : 'report.monthly',
          priority: i === 0 ? 'high' : 'normal',
        });
      expect(res.status).toBe(202);
      createdIds.push(res.body.job.id);
    }

    // Walk all 5 jobs using limit=2 cursor pagination
    const page1 = await request(app).get('/jobs?limit=2').set('x-api-key', apiKey);
    expect(page1.status).toBe(200);
    expect(page1.body.jobs).toHaveLength(2);
    expect(page1.body.page.has_more).toBe(true);

    const page2 = await request(app)
      .get(`/jobs?limit=2&cursor=${encodeURIComponent(page1.body.page.next_cursor)}`)
      .set('x-api-key', apiKey);
    expect(page2.status).toBe(200);
    expect(page2.body.jobs).toHaveLength(2);
    expect(page2.body.page.has_more).toBe(true);

    const page3 = await request(app)
      .get(`/jobs?limit=2&cursor=${encodeURIComponent(page2.body.page.next_cursor)}`)
      .set('x-api-key', apiKey);
    expect(page3.status).toBe(200);
    expect(page3.body.jobs).toHaveLength(1);
    expect(page3.body.page.has_more).toBe(false);
    expect(page3.body.page.next_cursor).toBeNull();

    const collectedIds = [...page1.body.jobs, ...page2.body.jobs, ...page3.body.jobs].map((j) => j.id);
    expect(new Set(collectedIds).size).toBe(5);
    expect(collectedIds.sort()).toEqual([...createdIds].sort());

    // Filter + search
    const searched = await request(app).get('/jobs?queue=emails&q=digest').set('x-api-key', apiKey);
    expect(searched.status).toBe(200);
    expect(searched.body.jobs.length).toBeGreaterThanOrEqual(2);
    expect(searched.body.jobs.every((j) => j.queue === 'emails' && j.type.includes('digest'))).toBe(true);

    // Tampered cursor
    const badCursor = await request(app).get('/jobs?cursor=not-valid-base64-json').set('x-api-key', apiKey);
    expect(badCursor.status).toBe(400);
    expect(badCursor.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('POST /jobs/:id/cancel', () => {
  it('cancels a PENDING job immediately, flags a RUNNING job, and rejects terminal jobs', async () => {
    const { apiKey } = await createTenantWithKey();

    // 1. Cancel PENDING job -> 200 CANCELLED
    const pendingRes = await request(app).post('/jobs').set('x-api-key', apiKey).send({ type: 'video.encode' });
    const pendingId = pendingRes.body.job.id;

    const cancelPending = await request(app).post(`/jobs/${pendingId}/cancel`).set('x-api-key', apiKey);
    expect(cancelPending.status).toBe(200);
    expect(cancelPending.body.outcome).toBe('cancelled');
    expect(cancelPending.body.job.status).toBe('CANCELLED');
    expect(cancelPending.body.job.finished_at).not.toBeNull();

    // 2. Cancelling an already terminal job -> 409
    const cancelAgain = await request(app).post(`/jobs/${pendingId}/cancel`).set('x-api-key', apiKey);
    expect(cancelAgain.status).toBe(409);
    expect(cancelAgain.body.error.code).toBe('JOB_ALREADY_TERMINAL');

    // 3. Cancel RUNNING job -> 202 cancel_requested
    const runningRes = await request(app).post('/jobs').set('x-api-key', apiKey).send({ type: 'video.encode' });
    const runningId = runningRes.body.job.id;
    await db.query(
      `UPDATE jobs SET status = 'RUNNING', locked_by = 'w-1', lease_expires_at = now() + interval '30 seconds', lease_version = 1 WHERE id = $1`,
      [runningId],
    );

    const cancelRunning = await request(app).post(`/jobs/${runningId}/cancel`).set('x-api-key', apiKey);
    expect(cancelRunning.status).toBe(202);
    expect(cancelRunning.body.outcome).toBe('cancel_requested');
    expect(cancelRunning.body.job.status).toBe('RUNNING');
    expect(cancelRunning.body.job.cancel_requested).toBe(true);
  });
});
