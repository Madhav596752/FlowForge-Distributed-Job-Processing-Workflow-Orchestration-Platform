import { withTransaction } from '@flowforge/shared';

/** @typedef {import('@flowforge/shared').DbPool} DbPool */
/** @typedef {import('@flowforge/shared').Logger} Logger */
/** @typedef {import('@flowforge/shared').RedisQueue} RedisQueue */

/**
 * Reaper & Reconciler:
 * 1. Detects dead/stalled workers whose `RUNNING` job leases expired and re-queues (or dead-letters) them.
 * 2. Prunes expired worker heartbeats from the active workers index.
 * 3. Reconciles runnable Postgres jobs missing from Redis (e.g. after Redis restart/flush).
 */
export class Reaper {
  /** @type {DbPool} */
  #db;
  /** @type {RedisQueue} */
  #queue;
  /** @type {Logger} */
  #logger;
  /** @type {number} */
  #intervalMs;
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
   *   queue: RedisQueue,
   *   logger: Logger,
   *   intervalMs?: number,
   *   batchSize?: number,
   *   metrics?: ReturnType<import('@flowforge/shared').createMetrics> | null,
   * }} options
   */
  constructor({ db, queue, logger, intervalMs = 5_000, batchSize = 100, metrics = null }) {
    this.#db = db;
    this.#queue = queue;
    this.#logger = logger.child({ component: 'reaper' });
    this.#intervalMs = intervalMs;
    this.#batchSize = batchSize;
    this.#metrics = metrics;
  }

  /**
   * Run one full reaper sweep: prune dead workers, reclaim expired leases, reconcile runnable jobs.
   * @returns {Promise<{ deadWorkers: string[], reclaimed: number, deadLettered: number, reconciled: number }>}
   */
  async tick() {
    const deadWorkers = await this.#queue.pruneDeadWorkers();
    if (deadWorkers.length > 0) {
      this.#logger.warn({ deadWorkers }, 'pruned dead workers with expired heartbeats');
    }

    const { reclaimed, deadLettered } = await this.#reclaimExpiredLeases();
    const orphaned = await this.#reclaimOrphanedProcessing();
    const reconciled = await this.#reconcileOverdueJobs();

    if (reclaimed > 0 || deadLettered > 0 || orphaned > 0 || reconciled > 0) {
      this.#logger.info({ reclaimed, deadLettered, orphaned, reconciled }, 'reaper sweep completed');
    }

    return { deadWorkers, reclaimed: reclaimed + orphaned, deadLettered, reconciled };
  }

  /** Start the background reaper loop. */
  start() {
    if (this.#loopPromise) return;
    this.#stopping = false;
    this.#loopPromise = this.#runLoop();
    this.#logger.info({ intervalMs: this.#intervalMs, batchSize: this.#batchSize }, 'reaper loop started');
  }

  /** Stop the reaper loop and wait for any active sweep to finish. */
  async stop() {
    this.#stopping = true;
    this.#wakeSleep?.();
    await this.#loopPromise;
    this.#loopPromise = null;
    this.#logger.info('reaper stopped cleanly');
  }

  async #runLoop() {
    while (!this.#stopping) {
      try {
        await this.tick();
      } catch (err) {
        this.#logger.error({ err }, 'reaper tick failed');
      }
      if (!this.#stopping) {
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            this.#wakeSleep = null;
            resolve();
          };
          const timer = setTimeout(done, this.#intervalMs);
          this.#wakeSleep = done;
        });
      }
    }
  }

  /**
   * Find `RUNNING` jobs whose `lease_expires_at < now()` and recover them.
   * Uses `jobs_running_lease_idx` and `FOR UPDATE SKIP LOCKED`.
   */
  async #reclaimExpiredLeases() {
    /** @type {Array<{ id: string, queue: string, priority: 'high' | 'normal' | 'low', action: 'requeue' | 'dlq' }>} */
    const actions = await withTransaction(this.#db, async (client) => {
      const { rows } = await client.query(
        `SELECT id, queue, type, priority, attempts, max_attempts, lease_version, locked_by, correlation_id
         FROM jobs
         WHERE status = 'RUNNING' AND lease_expires_at < now()
         ORDER BY lease_expires_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [this.#batchSize],
      );

      if (rows.length === 0) return [];

      /** @type {Array<{ id: string, queue: string, type: string, priority: 'high' | 'normal' | 'low', correlationId: string | null, action: 'requeue' | 'dlq' }>} */
      const planned = [];

      for (const job of rows) {
        await client.query(
          `UPDATE job_attempts
           SET status = 'LEASE_EXPIRED',
               finished_at = now(),
               duration_ms = GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - started_at)) * 1000))::int,
               error_code = 'LEASE_EXPIRED',
               error_message = 'Worker lease expired (crash or stall)'
           WHERE job_id = $1 AND lease_version = $2 AND status = 'RUNNING'`,
          [job.id, job.lease_version],
        );

        const canRetry = Number(job.attempts) < Number(job.max_attempts);
        if (canRetry) {
          await client.query(
            `UPDATE jobs
             SET status = 'QUEUED',
                 locked_by = NULL,
                 lease_expires_at = NULL,
                 last_error = 'LEASE_EXPIRED: worker died or stalled'
             WHERE id = $1 AND lease_version = $2`,
            [job.id, job.lease_version],
          );
          planned.push({
            id: job.id,
            queue: job.queue,
            type: job.type,
            priority: job.priority,
            correlationId: job.correlation_id ?? null,
            action: 'requeue',
          });
        } else {
          await client.query(
            `UPDATE jobs
             SET status = 'DEAD_LETTER',
                 finished_at = now(),
                 locked_by = NULL,
                 lease_expires_at = NULL,
                 last_error = 'LEASE_EXPIRED: max_attempts exhausted'
             WHERE id = $1 AND lease_version = $2`,
            [job.id, job.lease_version],
          );
          planned.push({
            id: job.id,
            queue: job.queue,
            type: job.type,
            priority: job.priority,
            correlationId: job.correlation_id ?? null,
            action: 'dlq',
          });
        }
      }

      return planned;
    });

    let reclaimed = 0;
    let deadLettered = 0;
    for (const item of actions) {
      this.#metrics?.lockFailures.inc({ source: 'lease_expired' });
      await this.#queue.reclaimLease(item.id);
      if (item.action === 'requeue') {
        await this.#queue.enqueue({ jobId: item.id, queue: item.queue, priority: item.priority });
        this.#metrics?.jobsRetried.inc({ queue: item.queue, type: item.type });
        this.#logger.warn({ job_id: item.id, correlation_id: item.correlationId }, 'reclaimed expired lease');
        reclaimed += 1;
      } else {
        await this.#queue.pushDlq(item.id);
        this.#metrics?.jobsDead.inc({ queue: item.queue, type: item.type });
        this.#logger.warn({ job_id: item.id, correlation_id: item.correlationId }, 'dead-lettered expired lease');
        deadLettered += 1;
      }
    }

    return { reclaimed, deadLettered };
  }

  /**
   * Recover jobs whose Redis `processing` lease expired while Postgres never transitioned
   * to `RUNNING` (worker killed between `dequeue.lua` and `#claimJob`) or already finished
   * (worker killed between Postgres `COMMIT` and `ack.lua`).
   * @returns {Promise<number>}
   */
  async #reclaimOrphanedProcessing() {
    const expiredIds = await this.#queue.getExpiredProcessing(this.#batchSize);
    if (expiredIds.length === 0) return 0;

    const { rows } = await this.#db.query(
      'SELECT id, queue, priority, status FROM jobs WHERE id = ANY($1::uuid[])',
      [expiredIds],
    );
    const byId = new Map(rows.map((r) => [r.id, r]));

    let recovered = 0;
    for (const jobId of expiredIds) {
      const job = byId.get(jobId);
      if (!job) {
        await this.#queue.reclaimLease(jobId);
        continue;
      }
      if (job.status === 'QUEUED' || job.status === 'PENDING' || job.status === 'RETRY_WAIT') {
        await this.#queue.reclaimLease(jobId);
        await this.#queue.enqueue({ jobId: job.id, queue: job.queue, priority: job.priority });
        recovered += 1;
      } else if (job.status === 'COMPLETED' || job.status === 'CANCELLED' || job.status === 'DEAD_LETTER') {
        await this.#queue.reclaimLease(jobId);
      }
    }
    return recovered;
  }

  /**
   * Re-enqueue overdue `RETRY_WAIT` jobs (whose Redis delayed entry may have been lost).
   */
  async #reconcileOverdueJobs() {
    const { rows } = await this.#db.query(
      `SELECT id, queue, priority
       FROM jobs
       WHERE status = 'RETRY_WAIT' AND run_at <= now() - interval '5 seconds'
       ORDER BY run_at ASC
       LIMIT $1`,
      [this.#batchSize],
    );

    let reconciled = 0;
    for (const row of rows) {
      const enqueued = await this.#queue.enqueue({
        jobId: row.id,
        queue: row.queue,
        priority: row.priority,
      });
      if (enqueued) reconciled += 1;
    }
    return reconciled;
  }
}
