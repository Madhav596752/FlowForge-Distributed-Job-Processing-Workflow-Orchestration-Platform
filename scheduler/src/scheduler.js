import { planScheduleTick, withTransaction } from '@flowforge/shared';

/** @typedef {import('@flowforge/shared').DbPool} DbPool */
/** @typedef {import('@flowforge/shared').Logger} Logger */
/** @typedef {import('@flowforge/shared').RedisQueue} RedisQueue */

/**
 * Distributed cron & delayed-job scheduler.
 * - Uses `FOR UPDATE SKIP LOCKED` on `schedules_due_idx` so N scheduler replicas process
 *   disjoint rows with zero overlap.
 * - Uses `ON CONFLICT (schedule_id, scheduled_for) DO NOTHING` as a second layer of safety.
 * - Handles missed runs via `misfire_policy` (`skip` vs `run_once`).
 * - Promotes due delayed jobs in Redis on every tick.
 */
export class Scheduler {
  /** @type {DbPool} */
  #db;
  /** @type {RedisQueue | null} */
  #queue;
  /** @type {Logger} */
  #logger;
  /** @type {number} */
  #tickMs;
  /** @type {number} */
  #batchSize;
  /** @type {boolean} */
  #stopping = false;
  /** @type {Promise<void> | null} */
  #loopPromise = null;
  /** @type {(() => void) | null} */
  #wakeSleep = null;
  /** @type {ReturnType<import('@flowforge/shared').createMetrics> | null} */
  #metrics;

  /**
   * @param {{
   *   db: DbPool,
   *   queue?: RedisQueue | null,
   *   logger: Logger,
   *   tickMs?: number,
   *   batchSize?: number,
   *   metrics?: ReturnType<import('@flowforge/shared').createMetrics> | null,
   * }} options
   */
  constructor({ db, queue = null, logger, tickMs = 1_000, batchSize = 50, metrics = null }) {
    this.#db = db;
    this.#queue = queue;
    this.#logger = logger.child({ component: 'scheduler' });
    this.#tickMs = tickMs;
    this.#batchSize = batchSize;
    this.#metrics = metrics;
  }

  /**
   * Run one scheduler tick: promote delayed Redis jobs and fire due Postgres schedules.
   * @returns {Promise<{ fired: number, skipped: number, promoted: number }>}
   */
  async tick() {
    const promoted = this.#queue ? await this.#queue.promoteDelayed(this.#batchSize) : 0;

    const { fired, skipped } = await withTransaction(this.#db, async (client) => {
      const { rows } = await client.query(
        `SELECT *, now() AS db_now
         FROM schedules
         WHERE enabled = true AND next_run_at <= now()
         ORDER BY next_run_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [this.#batchSize],
      );

      let firedCount = 0;
      let skippedCount = 0;

      for (const s of rows) {
        const scheduledFor = new Date(s.next_run_at);
        const now = new Date(s.db_now);
        const plan = planScheduleTick({
          cronExpr: s.cron_expr,
          timezone: s.timezone,
          misfirePolicy: s.misfire_policy,
          scheduledFor,
          now,
        });

        if (plan.shouldFire) {
          const idempotencyKey = `schedule:${s.id}:${scheduledFor.toISOString()}`;
          const correlationId = idempotencyKey;
          const inserted = await client.query(
            `INSERT INTO jobs (
               tenant_id, queue, type, payload, priority, max_attempts, timeout_ms,
               schedule_id, scheduled_for, idempotency_key, correlation_id
             )
             VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11)
             ON CONFLICT (schedule_id, scheduled_for) WHERE schedule_id IS NOT NULL DO NOTHING
             RETURNING id`,
            [
              s.tenant_id,
              s.queue,
              s.job_type,
              JSON.stringify(s.payload ?? {}),
              s.priority,
              s.max_attempts,
              s.timeout_ms,
              s.id,
              scheduledFor,
              idempotencyKey,
              correlationId,
            ],
          );

          if (inserted.rowCount === 1) {
            await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [
              inserted.rows[0].id,
            ]);
            this.#metrics?.jobsEnqueued.inc({ queue: s.queue, priority: s.priority });
            this.#logger.debug(
              { job_id: inserted.rows[0].id, schedule_id: s.id, correlation_id: correlationId },
              'scheduled job created',
            );
            firedCount += 1;
          }

          await client.query(`UPDATE schedules SET next_run_at = $1, last_run_at = $2 WHERE id = $3`, [
            plan.nextRunAt,
            now,
            s.id,
          ]);
        } else {
          await client.query(`UPDATE schedules SET next_run_at = $1 WHERE id = $2`, [plan.nextRunAt, s.id]);
          skippedCount += 1;
        }
      }

      return { fired: firedCount, skipped: skippedCount };
    });

    if (fired > 0 || skipped > 0 || promoted > 0) {
      this.#logger.info({ fired, skipped, promoted }, 'scheduler tick complete');
    }
    return { fired, skipped, promoted };
  }

  /** Start the background scheduler loop. */
  start() {
    if (this.#loopPromise) return;
    this.#stopping = false;
    this.#loopPromise = this.#runLoop();
    this.#logger.info({ tickMs: this.#tickMs, batchSize: this.#batchSize }, 'scheduler loop started');
  }

  /** Stop the scheduler loop and wait for any active tick to finish. */
  async stop() {
    this.#stopping = true;
    this.#wakeSleep?.();
    await this.#loopPromise;
    this.#loopPromise = null;
    this.#logger.info('scheduler stopped cleanly');
  }

  async #runLoop() {
    while (!this.#stopping) {
      try {
        await this.tick();
      } catch (err) {
        this.#logger.error({ err }, 'scheduler tick failed');
      }
      if (!this.#stopping) {
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            this.#wakeSleep = null;
            resolve();
          };
          const timer = setTimeout(done, this.#tickMs);
          this.#wakeSleep = done;
        });
      }
    }
  }
}
