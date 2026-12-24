import { validateCronSchedule, withTransaction } from '@flowforge/shared';
import { ConflictError, NotFoundError, ValidationError } from '../errors.js';

/** @typedef {import('@flowforge/shared').DbPool} DbPool */

/**
 * Validate cron expression + timezone and return the next UTC run date,
 * throwing a 400 ValidationError if invalid.
 * @param {string} cronExpr
 * @param {string} timezone
 * @returns {Date}
 */
function assertValidCron(cronExpr, timezone) {
  try {
    return validateCronSchedule(cronExpr, timezone);
  } catch (err) {
    throw new ValidationError(`Invalid cron_expr or timezone: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Create a new recurring schedule.
 * @param {DbPool} db
 * @param {{ tenantId: string, input: import('zod').z.infer<typeof import('./schemas.js').createScheduleBodySchema> }} params
 */
export async function createSchedule(db, { tenantId, input }) {
  const nextRunAt = assertValidCron(input.cron_expr, input.timezone);

  try {
    const { rows } = await db.query(
      `INSERT INTO schedules (
         tenant_id, name, queue, job_type, payload, priority, max_attempts, timeout_ms,
         cron_expr, timezone, misfire_policy, enabled, next_run_at
       )
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING *`,
      [
        tenantId,
        input.name,
        input.queue,
        input.job_type,
        JSON.stringify(input.payload),
        input.priority,
        input.max_attempts,
        input.timeout_ms,
        input.cron_expr,
        input.timezone,
        input.misfire_policy,
        input.enabled,
        nextRunAt,
      ],
    );
    return rows[0];
  } catch (err) {
    const pgErr = /** @type {{ code?: string }} */ (err);
    if (pgErr?.code === '23505') {
      throw new ConflictError('SCHEDULE_NAME_CONFLICT', `Schedule "${input.name}" already exists for this tenant`);
    }
    throw err;
  }
}

/**
 * List schedules for a tenant.
 * @param {DbPool} db
 * @param {{ tenantId: string, enabled?: boolean }} params
 */
export async function listSchedules(db, { tenantId, enabled }) {
  const values = [tenantId];
  let where = 'tenant_id = $1';
  if (enabled !== undefined) {
    values.push(enabled);
    where += ` AND enabled = $2`;
  }
  const { rows } = await db.query(`SELECT * FROM schedules WHERE ${where} ORDER BY name ASC`, values);
  return rows;
}

/**
 * Get a single schedule and its last 10 triggered jobs.
 * @param {DbPool} db
 * @param {{ tenantId: string, scheduleId: string }} params
 */
export async function getScheduleById(db, { tenantId, scheduleId }) {
  const { rows } = await db.query('SELECT * FROM schedules WHERE id = $1 AND tenant_id = $2', [scheduleId, tenantId]);
  const schedule = rows[0];
  if (!schedule) return null;

  const { rows: recentJobs } = await db.query(
    `SELECT id, status, attempts, scheduled_for, created_at, finished_at
     FROM jobs
     WHERE schedule_id = $1
     ORDER BY scheduled_for DESC
     LIMIT 10`,
    [scheduleId],
  );
  return { schedule, recent_jobs: recentJobs };
}

/**
 * Update a schedule; recomputes `next_run_at` if `cron_expr` or `timezone` changed.
 * @param {DbPool} db
 * @param {{
 *   tenantId: string,
 *   scheduleId: string,
 *   patch: import('zod').z.infer<typeof import('./schemas.js').updateScheduleBodySchema>,
 * }} params
 */
export async function updateSchedule(db, { tenantId, scheduleId, patch }) {
  return withTransaction(db, async (client) => {
    const { rows: existingRows } = await client.query(
      'SELECT * FROM schedules WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
      [scheduleId, tenantId],
    );
    const current = existingRows[0];
    if (!current) throw new NotFoundError('SCHEDULE_NOT_FOUND', `Schedule ${scheduleId} not found`);

    const nextCron = patch.cron_expr ?? current.cron_expr;
    const nextTz = patch.timezone ?? current.timezone;
    const nextRunAt =
      patch.cron_expr !== undefined || patch.timezone !== undefined
        ? assertValidCron(nextCron, nextTz)
        : current.next_run_at;

    /** @type {string[]} */
    const sets = [];
    /** @type {unknown[]} */
    const values = [];
    const push = (val) => {
      values.push(val);
      return `$${values.length}`;
    };

    if (patch.name !== undefined) sets.push(`name = ${push(patch.name)}`);
    if (patch.queue !== undefined) sets.push(`queue = ${push(patch.queue)}`);
    if (patch.job_type !== undefined) sets.push(`job_type = ${push(patch.job_type)}`);
    if (patch.payload !== undefined) sets.push(`payload = ${push(JSON.stringify(patch.payload))}::jsonb`);
    if (patch.priority !== undefined) sets.push(`priority = ${push(patch.priority)}`);
    if (patch.max_attempts !== undefined) sets.push(`max_attempts = ${push(patch.max_attempts)}`);
    if (patch.timeout_ms !== undefined) sets.push(`timeout_ms = ${push(patch.timeout_ms)}`);
    if (patch.cron_expr !== undefined) sets.push(`cron_expr = ${push(patch.cron_expr)}`);
    if (patch.timezone !== undefined) sets.push(`timezone = ${push(patch.timezone)}`);
    if (patch.misfire_policy !== undefined) sets.push(`misfire_policy = ${push(patch.misfire_policy)}`);
    if (patch.enabled !== undefined) sets.push(`enabled = ${push(patch.enabled)}`);
    if (patch.cron_expr !== undefined || patch.timezone !== undefined) {
      sets.push(`next_run_at = ${push(nextRunAt)}`);
    }

    const idParam = push(scheduleId);
    try {
      const { rows } = await client.query(
        `UPDATE schedules SET ${sets.join(', ')} WHERE id = ${idParam} RETURNING *`,
        values,
      );
      return rows[0];
    } catch (err) {
      const pgErr = /** @type {{ code?: string }} */ (err);
      if (pgErr?.code === '23505') {
        throw new ConflictError('SCHEDULE_NAME_CONFLICT', `Schedule "${patch.name}" already exists for this tenant`);
      }
      throw err;
    }
  });
}

/**
 * Delete a schedule (existing jobs keep their history with schedule_id = NULL).
 * @param {DbPool} db
 * @param {{ tenantId: string, scheduleId: string }} params
 */
export async function deleteSchedule(db, { tenantId, scheduleId }) {
  const { rowCount } = await db.query('DELETE FROM schedules WHERE id = $1 AND tenant_id = $2', [
    scheduleId,
    tenantId,
  ]);
  if (rowCount === 0) throw new NotFoundError('SCHEDULE_NOT_FOUND', `Schedule ${scheduleId} not found`);
}

/**
 * Pause or resume a schedule. Resuming recomputes `next_run_at` from `now()`.
 * @param {DbPool} db
 * @param {{ tenantId: string, scheduleId: string, enabled: boolean }} params
 */
export async function setScheduleEnabled(db, { tenantId, scheduleId, enabled }) {
  return withTransaction(db, async (client) => {
    const { rows } = await client.query('SELECT * FROM schedules WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [
      scheduleId,
      tenantId,
    ]);
    const current = rows[0];
    if (!current) throw new NotFoundError('SCHEDULE_NOT_FOUND', `Schedule ${scheduleId} not found`);

    const nextRunAt = enabled ? assertValidCron(current.cron_expr, current.timezone) : current.next_run_at;
    const { rows: updated } = await client.query(
      'UPDATE schedules SET enabled = $1, next_run_at = $2 WHERE id = $3 RETURNING *',
      [enabled, nextRunAt, scheduleId],
    );
    return updated[0];
  });
}

/**
 * Immediately trigger a schedule outside its normal cron cadence.
 * @param {DbPool} db
 * @param {{ tenantId: string, scheduleId: string }} params
 */
export async function runScheduleNow(db, { tenantId, scheduleId }) {
  return withTransaction(db, async (client) => {
    const { rows } = await client.query('SELECT * FROM schedules WHERE id = $1 AND tenant_id = $2', [
      scheduleId,
      tenantId,
    ]);
    const s = rows[0];
    if (!s) throw new NotFoundError('SCHEDULE_NOT_FOUND', `Schedule ${scheduleId} not found`);

    const { rows: inserted } = await client.query(
      `INSERT INTO jobs (
         tenant_id, queue, type, payload, priority, max_attempts, timeout_ms,
         schedule_id, scheduled_for
       )
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, now())
       RETURNING *`,
      [
        s.tenant_id,
        s.queue,
        s.job_type,
        JSON.stringify(s.payload ?? {}),
        s.priority,
        s.max_attempts,
        s.timeout_ms,
        s.id,
      ],
    );
    const job = inserted[0];
    await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [job.id]);
    await client.query('UPDATE schedules SET last_run_at = now() WHERE id = $1', [s.id]);
    return job;
  });
}
