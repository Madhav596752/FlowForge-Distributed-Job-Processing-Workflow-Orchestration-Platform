import { advanceWorkflowOnParentOutcome, TERMINAL_JOB_STATUSES, withTransaction } from '@flowforge/shared';
import { AppError, ConflictError, NotFoundError } from '../errors.js';
import { decodeCursor, encodeCursor } from './schemas.js';

/** @typedef {import('@flowforge/shared').DbPool} DbPool */

/**
 * Escape LIKE wildcards so user search terms never act as regex/glob surprises.
 * @param {string} term
 * @returns {string}
 */
function escapeLike(term) {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Create a job + outbox event inside a single Postgres transaction.
 * Supports optional `Idempotency-Key` deduplication.
 * @param {DbPool} db
 * @param {{
 *   tenantId: string,
 *   input: import('zod').z.infer<typeof import('./schemas.js').createJobBodySchema>,
 *   idempotencyKey?: string,
 * }} params
 */
export async function createJob(db, { tenantId, input, idempotencyKey, correlationId }) {
  return withTransaction(db, async (client) => {
    // If idempotencyKey was already used, return existing job without counting against quota.
    if (idempotencyKey) {
      const { rows: existingRows } = await client.query(
        'SELECT * FROM jobs WHERE tenant_id = $1 AND idempotency_key = $2',
        [tenantId, idempotencyKey],
      );
      if (existingRows.length > 0) {
        const existing = existingRows[0];
        if (existing.type !== input.type || existing.queue !== input.queue) {
          throw new ConflictError(
            'IDEMPOTENCY_KEY_CONFLICT',
            'Idempotency-Key was already used for a different job type or queue',
            { existing_job_id: existing.id },
          );
        }
        return { job: existing, deduplicated: true };
      }
    }

    // Enforce per-tenant queued/active job quota
    const { rows: quotaRows } = await client.query(
      `SELECT t.max_queued_jobs,
              (SELECT count(*)::int FROM jobs WHERE tenant_id = $1 AND status IN ('PENDING', 'QUEUED', 'RUNNING', 'RETRY_WAIT')) AS active_count
       FROM tenants t
       WHERE t.id = $1`,
      [tenantId],
    );
    const quota = quotaRows[0];
    if (quota && quota.active_count >= quota.max_queued_jobs) {
      throw new AppError(
        429,
        'TENANT_QUOTA_EXCEEDED',
        `Tenant active job quota exceeded (${quota.active_count}/${quota.max_queued_jobs})`,
      );
    }

    const values = [
      tenantId,
      input.queue,
      input.type,
      JSON.stringify(input.payload),
      input.priority,
      input.max_attempts,
      input.timeout_ms,
      input.run_at ?? null,
      idempotencyKey ?? null,
      correlationId ?? null,
    ];

    const insertSql = idempotencyKey
      ? `INSERT INTO jobs (
           tenant_id, queue, type, payload, priority, max_attempts, timeout_ms, run_at, idempotency_key, correlation_id
         )
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, COALESCE($8::timestamptz, now()), $9, $10)
         ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING *`
      : `INSERT INTO jobs (
           tenant_id, queue, type, payload, priority, max_attempts, timeout_ms, run_at, idempotency_key, correlation_id
         )
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, COALESCE($8::timestamptz, now()), $9, $10)
         RETURNING *`;

    const inserted = await client.query(insertSql, values);

    if (inserted.rowCount === 1) {
      const job = inserted.rows[0];
      await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [job.id]);
      return { job, deduplicated: false };
    }

    const { rows } = await client.query(
      'SELECT * FROM jobs WHERE tenant_id = $1 AND idempotency_key = $2',
      [tenantId, idempotencyKey],
    );
    const existing = rows[0];
    if (!existing) {
      throw new Error('Idempotency conflict detected but existing job could not be loaded');
    }

    if (existing.type !== input.type || existing.queue !== input.queue) {
      throw new ConflictError(
        'IDEMPOTENCY_KEY_CONFLICT',
        'Idempotency-Key was already used for a different job type or queue',
        { existing_job_id: existing.id },
      );
    }

    return { job: existing, deduplicated: true };
  });
}

/**
 * Fetch a single job (scoped by tenant) along with its execution attempt history.
 * @param {DbPool} db
 * @param {{ tenantId: string, jobId: string }} params
 */
export async function getJobById(db, { tenantId, jobId }) {
  const { rows: jobRows } = await db.query('SELECT * FROM jobs WHERE id = $1 AND tenant_id = $2', [jobId, tenantId]);
  const job = jobRows[0];
  if (!job) return null;

  const { rows: attempts } = await db.query(
    `SELECT id, attempt_number, lease_version, worker_id, status, error_code, error_message,
            started_at, finished_at, duration_ms
     FROM job_attempts
     WHERE job_id = $1
     ORDER BY lease_version ASC`,
    [jobId],
  );

  return { job, attempts };
}

/**
 * List jobs for a tenant with optional filters, search, and keyset cursor pagination.
 * @param {DbPool} db
 * @param {{
 *   tenantId: string,
 *   query: import('zod').z.infer<typeof import('./schemas.js').listJobsQuerySchema>,
 * }} params
 */
export async function listJobs(db, { tenantId, query }) {
  const conditions = ['tenant_id = $1'];
  /** @type {unknown[]} */
  const values = [tenantId];
  const push = (val) => {
    values.push(val);
    return `$${values.length}`;
  };

  if (query.status) conditions.push(`status = ${push(query.status)}`);
  if (query.queue) conditions.push(`queue = ${push(query.queue)}`);
  if (query.type) conditions.push(`type = ${push(query.type)}`);
  if (query.priority) conditions.push(`priority = ${push(query.priority)}`);

  if (query.q) {
    const pattern = push(`%${escapeLike(query.q)}%`);
    conditions.push(`(type ILIKE ${pattern} ESCAPE '\\' OR queue ILIKE ${pattern} ESCAPE '\\' OR idempotency_key ILIKE ${pattern} ESCAPE '\\' OR id::text ILIKE ${pattern} ESCAPE '\\')`);
  }

  const sortBy = query.sort_by ?? 'created_at';
  const sortDir = (query.sort_dir ?? 'desc').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
  const useKeyset = sortBy === 'created_at' && sortDir === 'DESC' && query.offset === undefined;

  if (query.cursor && useKeyset) {
    const cursor = decodeCursor(query.cursor);
    const tsParam = push(cursor.created_at);
    const idParam = push(cursor.id);
    conditions.push(`(created_at, id) < (${tsParam}::timestamptz, ${idParam}::uuid)`);
  }

  const orderColumn =
    sortBy === 'priority'
      ? `CASE priority WHEN 'high' THEN 3 WHEN 'normal' THEN 2 ELSE 1 END`
      : sortBy;

  const limitParam = push(query.limit + 1);
  const offsetClause = !useKeyset && query.offset ? `OFFSET ${push(query.offset)}` : '';
  const sql = `
    SELECT *
    FROM jobs
    WHERE ${conditions.join(' AND ')}
    ORDER BY ${orderColumn} ${sortDir}, id ${sortDir}
    LIMIT ${limitParam}
    ${offsetClause}
  `;

  const { rows } = await db.query(sql, values);
  const hasMore = rows.length > query.limit;
  const jobs = hasMore ? rows.slice(0, query.limit) : rows;
  const last = jobs.at(-1);

  return {
    jobs,
    page: {
      limit: query.limit,
      has_more: hasMore,
      next_cursor: useKeyset && hasMore && last ? encodeCursor(last.created_at, last.id) : null,
      next_offset: !useKeyset && hasMore ? (query.offset ?? 0) + query.limit : null,
    },
  };
}

/**
 * Cancel a job if not already terminal. Running jobs are flagged `cancel_requested = true`
 * for cooperative cancellation by the worker.
 * @param {DbPool} db
 * @param {{ tenantId: string, jobId: string }} params
 */
export async function cancelJob(db, { tenantId, jobId }) {
  return withTransaction(db, async (client) => {
    const { rows } = await client.query('SELECT * FROM jobs WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [
      jobId,
      tenantId,
    ]);
    const current = rows[0];
    if (!current) {
      throw new NotFoundError('JOB_NOT_FOUND', `Job ${jobId} not found`);
    }

    if (TERMINAL_JOB_STATUSES.includes(current.status)) {
      throw new ConflictError('JOB_ALREADY_TERMINAL', `Cannot cancel job in status ${current.status}`);
    }

    if (current.status === 'RUNNING') {
      const { rows: updated } = await client.query(
        'UPDATE jobs SET cancel_requested = true WHERE id = $1 RETURNING *',
        [jobId],
      );
      return { job: updated[0], outcome: 'cancel_requested' };
    }

    const { rows: updated } = await client.query(
      `UPDATE jobs
       SET status = 'CANCELLED',
           waiting_for_parents = false,
           cancel_requested = true,
           finished_at = now(),
           locked_by = NULL,
           lease_expires_at = NULL
       WHERE id = $1
       RETURNING *`,
      [jobId],
    );
    await advanceWorkflowOnParentOutcome(client, { jobId, outcome: 'CANCELLED' });
    return { job: updated[0], outcome: 'cancelled' };
  });
}

/**
 * Requeue a DEAD_LETTER job: resets attempts to 0, increments replay_count, keeps
 * lease_version + job_attempts audit history intact, and writes a JOB_REPLAY outbox event.
 * @param {DbPool} db
 * @param {{ tenantId: string, jobId: string }} params
 */
export async function requeueDeadJob(db, { tenantId, jobId }) {
  return withTransaction(db, async (client) => {
    const { rows } = await client.query('SELECT * FROM jobs WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [
      jobId,
      tenantId,
    ]);
    const current = rows[0];
    if (!current) {
      throw new NotFoundError('JOB_NOT_FOUND', `Job ${jobId} not found`);
    }
    if (current.status !== 'DEAD_LETTER') {
      throw new ConflictError('JOB_NOT_DEAD', `Only DEAD_LETTER jobs can be requeued (current status: ${current.status})`);
    }

    const { rows: updated } = await client.query(
      `UPDATE jobs
       SET status = 'PENDING',
           attempts = 0,
           replay_count = replay_count + 1,
           run_at = now(),
           finished_at = NULL,
           last_error = NULL,
           cancel_requested = false,
           locked_by = NULL,
           lease_expires_at = NULL
       WHERE id = $1
       RETURNING *`,
      [jobId],
    );

    await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_REPLAY')`, [jobId]);
    return updated[0];
  });
}

/**
 * Bulk cancel or retry (DLQ) jobs for a tenant.
 * @param {DbPool} db
 * @param {{ tenantId: string, action: 'cancel' | 'retry', ids: string[] }} params
 * @returns {Promise<{ updated: number, skipped: number, ids: string[] }>}
 */
export async function bulkUpdateJobs(db, { tenantId, action, ids }) {
  return withTransaction(db, async (client) => {
    if (action === 'cancel') {
      const { rows } = await client.query(
        `UPDATE jobs
         SET status = CASE WHEN status = 'RUNNING' THEN status ELSE 'CANCELLED' END,
             cancel_requested = true,
             finished_at = CASE WHEN status = 'RUNNING' THEN finished_at ELSE now() END,
             locked_by = CASE WHEN status = 'RUNNING' THEN locked_by ELSE NULL END,
             lease_expires_at = CASE WHEN status = 'RUNNING' THEN lease_expires_at ELSE NULL END
         WHERE tenant_id = $1
           AND id = ANY($2::uuid[])
           AND status NOT IN ('COMPLETED', 'DEAD_LETTER', 'CANCELLED')
         RETURNING id`,
        [tenantId, ids],
      );
      return {
        updated: rows.length,
        skipped: ids.length - rows.length,
        ids: rows.map((r) => r.id),
      };
    }

    const { rows } = await client.query(
      `UPDATE jobs
       SET status = 'PENDING',
           attempts = 0,
           replay_count = replay_count + 1,
           run_at = now(),
           finished_at = NULL,
           last_error = NULL,
           cancel_requested = false,
           locked_by = NULL,
           lease_expires_at = NULL
       WHERE tenant_id = $1
         AND id = ANY($2::uuid[])
         AND status = 'DEAD_LETTER'
       RETURNING id`,
      [tenantId, ids],
    );

    for (const row of rows) {
      await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_REPLAY')`, [row.id]);
    }

    return {
      updated: rows.length,
      skipped: ids.length - rows.length,
      ids: rows.map((r) => r.id),
    };
  });
}

/**
 * Bulk-insert sample demo jobs + outbox events in one fast transaction.
 * Respects `tenants.max_queued_jobs` quota.
 * @param {DbPool} db
 * @param {{ tenantId: string, count: number, failureRate: number, correlationId?: string }} params
 */
export async function createDemoLoad(db, { tenantId, count, failureRate, correlationId }) {
  return withTransaction(db, async (client) => {
    const { rows: quotaRows } = await client.query(
      `SELECT t.max_queued_jobs,
              (SELECT count(*)::int FROM jobs WHERE tenant_id = $1 AND status IN ('PENDING', 'QUEUED', 'RUNNING', 'RETRY_WAIT')) AS active_count
       FROM tenants t
       WHERE t.id = $1`,
      [tenantId],
    );
    const quota = quotaRows[0];
    if (quota && quota.active_count + count > quota.max_queued_jobs) {
      throw new AppError(
        429,
        'TENANT_QUOTA_EXCEEDED',
        `Demo load (${count}) would exceed tenant active job quota (${quota.active_count}/${quota.max_queued_jobs})`,
      );
    }

    const types = ['send_email', 'generate_report', 'resize_image'];
    const queues = ['emails', 'reports', 'images'];
    const priorities = ['high', 'normal', 'normal', 'low'];

    /** @type {string[]} */
    const ids = [];
    for (let i = 0; i < count; i += 1) {
      const idx = i % types.length;
      const prio = priorities[i % priorities.length];
      const payload = {
        demo: true,
        batchIndex: i + 1,
        durationMs: 60 + (i % 5) * 40,
        failureRate,
      };
      const { rows } = await client.query(
        `INSERT INTO jobs (tenant_id, queue, type, payload, priority, max_attempts, correlation_id)
         VALUES ($1, $2, $3, $4::jsonb, $5, 3, $6)
         RETURNING id`,
        [tenantId, queues[idx], types[idx], JSON.stringify(payload), prio, correlationId ?? null],
      );
      ids.push(rows[0].id);
    }

    await client.query(
      `INSERT INTO outbox_events (job_id, event_type)
       SELECT unnest($1::uuid[]), 'JOB_ENQUEUE'`,
      [ids],
    );

    return { created: ids.length };
  });
}
