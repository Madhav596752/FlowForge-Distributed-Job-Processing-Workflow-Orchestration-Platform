import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger, Migrator } from '@flowforge/shared';
import { createTestDatabase, pgError, repoMigrationsDir } from './helpers/test-db.js';

/**
 * Tests the REAL schema in /migrations: constraints reject bad data, and every index is
 * actually usable by the query it was designed for.
 */

const logger = createLogger({ service: 'schema-test', level: 'silent' });

/** @type {import('./helpers/test-db.js').TestDatabase} */
let db;
/** @type {pg.Pool} */
let pool;

beforeAll(async () => {
  db = await createTestDatabase();
  await new Migrator({ connectionString: db.url, migrationsDir: repoMigrationsDir, logger }).up();
  pool = new pg.Pool({ connectionString: db.url, max: 4 });
});

afterAll(async () => {
  await pool?.end();
  await db?.drop();
});

/** @returns {Promise<string>} */
async function createTenant() {
  const slug = `t-${randomUUID().slice(0, 8)}`;
  const { rows } = await pool.query('INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id', [
    slug,
    `Tenant ${slug}`,
  ]);
  return rows[0].id;
}

/**
 * Insert a job with sensible defaults; `overrides` maps column -> value.
 * @param {string} tenantId
 * @param {Record<string, unknown>} [overrides]
 * @returns {Promise<string>}
 */
async function insertJob(tenantId, overrides = {}) {
  const columns = { tenant_id: tenantId, queue: 'default', type: 'email.send', ...overrides };
  const names = Object.keys(columns);
  const placeholders = names.map((_, i) => `$${i + 1}`);
  const { rows } = await pool.query(
    `INSERT INTO jobs (${names.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING id`,
    Object.values(columns),
  );
  return rows[0].id;
}

/**
 * @param {string} jobId
 * @param {number} leaseVersion
 * @param {Record<string, unknown>} [extra]
 */
async function insertAttempt(jobId, leaseVersion, extra = {}) {
  const columns = { job_id: jobId, attempt_number: leaseVersion, lease_version: leaseVersion, worker_id: 'w1', ...extra };
  const names = Object.keys(columns);
  await pool.query(
    `INSERT INTO job_attempts (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(columns),
  );
}

describe('migrations', () => {
  it('apply cleanly and leave nothing pending', async () => {
    const status = await new Migrator({ connectionString: db.url, migrationsDir: repoMigrationsDir, logger }).status();
    expect(status.pending).toEqual([]);
    expect(status.applied.map((m) => m.version)).toEqual(['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009']);
  });
});

describe('jobs constraints', () => {
  it('idempotency keys are unique per tenant, not globally, and NULL keys never collide', async () => {
    const tenantA = await createTenant();
    const tenantB = await createTenant();
    await insertJob(tenantA, { idempotency_key: 'order-42' });

    expect(await pgError(insertJob(tenantA, { idempotency_key: 'order-42' }))).toEqual({
      code: '23505', // unique_violation
      constraint: 'jobs_tenant_idempotency_key',
    });
    await expect(insertJob(tenantB, { idempotency_key: 'order-42' })).resolves.toBeTypeOf('string');
    await insertJob(tenantA);
    await expect(insertJob(tenantA)).resolves.toBeTypeOf('string');
  });

  it('ON CONFLICT DO NOTHING turns a duplicate submit into a no-op (the API pattern)', async () => {
    const tenant = await createTenant();
    const sql = `
      INSERT INTO jobs (tenant_id, queue, type, idempotency_key) VALUES ($1, 'default', 'email.send', 'dup')
      ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
      RETURNING id`;
    expect((await pool.query(sql, [tenant])).rowCount).toBe(1);
    expect((await pool.query(sql, [tenant])).rowCount).toBe(0);
  });

  it('allows only one job per schedule occurrence (two schedulers cannot double-fire a cron)', async () => {
    const tenant = await createTenant();
    const { rows } = await pool.query(
      `INSERT INTO schedules (tenant_id, name, queue, job_type, cron_expr, next_run_at)
       VALUES ($1, 'daily-report', 'reports', 'report.daily', '0 7 * * *', now()) RETURNING id`,
      [tenant],
    );
    const occurrence = { schedule_id: rows[0].id, scheduled_for: '2026-12-24T07:00:00Z' };
    await insertJob(tenant, occurrence);
    expect(await pgError(insertJob(tenant, occurrence))).toEqual({
      code: '23505',
      constraint: 'jobs_schedule_occurrence_key',
    });
  });

  it('rejects a RUNNING job without an owner/lease (the reaper could never recover it)', async () => {
    const tenant = await createTenant();
    expect(await pgError(insertJob(tenant, { status: 'RUNNING' }))).toEqual({
      code: '23514', // check_violation
      constraint: 'jobs_running_has_lease',
    });
    await expect(
      insertJob(tenant, { status: 'RUNNING', locked_by: 'w1', lease_expires_at: new Date(Date.now() + 30_000) }),
    ).resolves.toBeTypeOf('string');
  });

  it('requires finished_at exactly for terminal states', async () => {
    const tenant = await createTenant();
    expect((await pgError(insertJob(tenant, { status: 'COMPLETED' }))).constraint).toBe('jobs_finished_at_iff_terminal');
    expect((await pgError(insertJob(tenant, { finished_at: new Date() }))).constraint).toBe(
      'jobs_finished_at_iff_terminal',
    );
  });

  it('rejects unknown statuses and queue names that would break Redis keys', async () => {
    const tenant = await createTenant();
    expect((await pgError(insertJob(tenant, { status: 'DONE' }))).constraint).toBe('jobs_status_valid');
    expect((await pgError(insertJob(tenant, { queue: 'emails:{high}' }))).constraint).toBe('jobs_queue_format');
    expect((await pgError(insertJob(tenant, { payload: '[1,2]' }))).constraint).toBe('jobs_payload_is_object');
  });

  it('keeps updated_at current via trigger', async () => {
    const tenant = await createTenant();
    const id = await insertJob(tenant, {
      created_at: new Date(Date.now() - 3_600_000),
      updated_at: new Date(Date.now() - 3_600_000),
    });
    await pool.query(`UPDATE jobs SET status = 'QUEUED' WHERE id = $1`, [id]);
    const { rows } = await pool.query(
      `SELECT updated_at > created_at + interval '59 minutes' AS fresh FROM jobs WHERE id = $1`,
      [id],
    );
    expect(rows[0]?.fresh).toBe(true);
  });

  it('refuses to delete a tenant that still has jobs (job history is never silently erased)', async () => {
    const tenant = await createTenant();
    await insertJob(tenant);
    expect((await pgError(pool.query('DELETE FROM tenants WHERE id = $1', [tenant]))).code).toBe('23503');
  });

  it('fencing: an UPDATE guarded by a stale lease_version matches zero rows', async () => {
    const tenant = await createTenant();
    const id = await insertJob(tenant, {
      status: 'RUNNING',
      locked_by: 'worker-2',
      lease_expires_at: new Date(Date.now() + 30_000),
      lease_version: 2,
    });
    const zombie = await pool.query(
      `UPDATE jobs SET status = 'COMPLETED', finished_at = now(), locked_by = NULL, lease_expires_at = NULL
       WHERE id = $1 AND lease_version = $2`,
      [id, 1],
    );
    expect(zombie.rowCount).toBe(0);
  });
});

describe('job_attempts constraints', () => {
  it('stores one row per try with error + duration, unique per (job, lease_version)', async () => {
    const tenant = await createTenant();
    const job = await insertJob(tenant);
    const startedAt = new Date();
    await insertAttempt(job, 1, {
      status: 'FAILED',
      error_code: 'SMTP_TIMEOUT',
      error_message: 'connect ETIMEDOUT',
      started_at: startedAt,
      finished_at: new Date(startedAt.getTime() + 1_000),
      duration_ms: 1_000,
    });
    expect(await pgError(insertAttempt(job, 1))).toEqual({ code: '23505', constraint: 'job_attempts_job_lease_key' });
  });

  it('allows at most one RUNNING attempt per job', async () => {
    const tenant = await createTenant();
    const job = await insertJob(tenant);
    await insertAttempt(job, 1);
    expect(await pgError(insertAttempt(job, 2))).toEqual({
      code: '23505',
      constraint: 'job_attempts_one_running_per_job',
    });

    // Correct flow: close the stale attempt first, then the new claim can record its attempt.
    await pool.query(
      `UPDATE job_attempts SET status = 'LEASE_EXPIRED', finished_at = now(), duration_ms = 30000,
              error_message = 'lease expired' WHERE job_id = $1 AND status = 'RUNNING'`,
      [job],
    );
    await expect(insertAttempt(job, 2)).resolves.toBeUndefined();
  });

  it('rejects inconsistent attempt rows', async () => {
    const tenant = await createTenant();
    const job = await insertJob(tenant);
    const startedAt = new Date();
    const finished = { started_at: startedAt, finished_at: new Date(startedAt.getTime() + 10), duration_ms: 10 };
    expect((await pgError(insertAttempt(job, 1, { status: 'SUCCEEDED' }))).constraint).toBe(
      'job_attempts_finished_iff_not_running',
    );
    expect(
      (await pgError(insertAttempt(job, 1, { status: 'SUCCEEDED', ...finished, error_message: 'x' }))).constraint,
    ).toBe('job_attempts_no_error_on_success');
    expect(
      (
        await pgError(
          insertAttempt(job, 1, {
            status: 'FAILED',
            started_at: startedAt,
            finished_at: new Date(startedAt.getTime() - 10),
            duration_ms: 0,
          }),
        )
      ).constraint,
    ).toBe('job_attempts_finished_after_started');
    expect(
      (await pgError(insertAttempt(job, 1, { status: 'FAILED', started_at: startedAt, finished_at: startedAt })))
        .constraint,
    ).toBe('job_attempts_duration_iff_finished');
  });
});

describe('indexes are used by the queries they were designed for', () => {
  /** @type {string} */
  let tenantId;
  /** @type {string} */
  let jobId;
  /** @type {string} */
  let scheduleId;

  beforeAll(async () => {
    // Realistic shape: thousands of finished jobs / published events, a handful of live ones.
    tenantId = await createTenant();
    await pool.query(
      `INSERT INTO jobs (tenant_id, queue, type, status, finished_at, created_at)
       SELECT $1, 'default', 'email.send', 'COMPLETED', now(), now() - (g || ' seconds')::interval
       FROM generate_series(1, 3000) g`,
      [tenantId],
    );
    jobId = await insertJob(tenantId, { status: 'RETRY_WAIT', run_at: new Date(Date.now() - 1_000) });
    await pool.query(
      `INSERT INTO outbox_events (job_id, event_type, published_at)
       SELECT $1, 'JOB_ENQUEUE', now() FROM generate_series(1, 3000)`,
      [jobId],
    );
    await pool.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [jobId]);
    const { rows } = await pool.query(
      `INSERT INTO schedules (tenant_id, name, queue, job_type, cron_expr, next_run_at)
       VALUES ($1, 'idx-test', 'reports', 'report.daily', '* * * * *', now()) RETURNING id`,
      [tenantId],
    );
    scheduleId = rows[0].id;
    await pool.query('ANALYZE');
  });

  /**
   * @param {unknown} plan
   * @param {Set<string>} [found]
   * @returns {Set<string>}
   */
  function indexNames(plan, found = new Set()) {
    if (Array.isArray(plan)) plan.forEach((p) => indexNames(p, found));
    else if (plan && typeof plan === 'object') {
      for (const [key, value] of Object.entries(plan)) {
        if (key === 'Index Name' && typeof value === 'string') found.add(value);
        else indexNames(value, found);
      }
    }
    return found;
  }

  /** @type {Array<[string, () => string]>} */
  const cases = [
    ['api_keys_key_prefix_key', () => `SELECT tenant_id, key_hash FROM api_keys WHERE key_prefix = 'abcd1234'`],
    ['api_keys_tenant_created_idx', () => `SELECT id FROM api_keys WHERE tenant_id = '${tenantId}' ORDER BY created_at DESC`],
    [
      'schedules_due_idx',
      () => `SELECT id FROM schedules WHERE enabled AND next_run_at <= now()
             ORDER BY next_run_at LIMIT 50 FOR UPDATE SKIP LOCKED`,
    ],
    [
      'jobs_tenant_idempotency_key',
      () => `SELECT id FROM jobs WHERE tenant_id = '${tenantId}' AND idempotency_key = 'order-42'`,
    ],
    [
      'jobs_schedule_occurrence_key',
      () => `SELECT id FROM jobs WHERE schedule_id = '${scheduleId}' ORDER BY scheduled_for DESC LIMIT 20`,
    ],
    [
      'jobs_tenant_created_idx',
      () => `SELECT id FROM jobs WHERE tenant_id = '${tenantId}'
             ORDER BY created_at DESC, id DESC LIMIT 50`,
    ],
    [
      'jobs_tenant_status_created_idx',
      () => `SELECT id FROM jobs WHERE tenant_id = '${tenantId}' AND status = 'DEAD_LETTER'
             ORDER BY created_at DESC, id DESC LIMIT 50`,
    ],
    [
      'jobs_runnable_idx',
      () => `SELECT id FROM jobs WHERE status = 'RETRY_WAIT' AND run_at <= now() ORDER BY run_at LIMIT 500`,
    ],
    [
      'jobs_running_lease_idx',
      () => `SELECT id, lease_version FROM jobs WHERE status = 'RUNNING' AND lease_expires_at < now()
             ORDER BY lease_expires_at LIMIT 100`,
    ],
    ['job_attempts_job_lease_key', () => `SELECT id FROM job_attempts WHERE job_id = '${jobId}' ORDER BY lease_version`],
    [
      'outbox_events_unpublished_idx',
      () => `SELECT id, job_id FROM outbox_events WHERE published_at IS NULL
             ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED`,
    ],
  ];

  it.each(cases)('%s', async (expectedIndex, sql) => {
    const client = await pool.connect();
    try {
      // With seq scans disabled the planner must pick its best INDEX: proves the index is
      // usable for this exact query shape (and is the preferred one among the indexes).
      await client.query('SET enable_seqscan = off');
      const { rows } = await client.query(`EXPLAIN (FORMAT JSON) ${sql()}`);
      expect([...indexNames(rows[0]?.['QUERY PLAN'])]).toContain(expectedIndex);
    } finally {
      await client.query('RESET enable_seqscan');
      client.release();
    }
  });
});
