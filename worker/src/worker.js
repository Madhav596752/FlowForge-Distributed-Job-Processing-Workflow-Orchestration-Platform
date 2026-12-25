import { randomUUID } from 'node:crypto';
import { advanceWorkflowOnParentOutcome, calculateBackoffDelay, withTransaction } from '@flowforge/shared';
import { JobExecutionError } from './handlers/registry.js';

/** @typedef {import('@flowforge/shared').DbPool} DbPool */
/** @typedef {import('@flowforge/shared').Logger} Logger */
/** @typedef {import('@flowforge/shared').RedisQueue} RedisQueue */
/** @typedef {import('./handlers/registry.js').HandlerRegistry} HandlerRegistry */

/**
 * Pull-based distributed worker pool.
 * - Pulls up to `concurrency` jobs atomically via Redis `dequeue.lua`.
 * - Claims each job in PostgreSQL with a monotonic `lease_version` fencing token.
 * - Renews leases & checks `cancel_requested` via heartbeats.
 * - Drains all in-flight jobs cleanly on `stop()` (SIGTERM/SIGINT).
 */
export class Worker {
  /** @type {string} */
  #workerId;
  /** @type {DbPool} */
  #db;
  /** @type {RedisQueue} */
  #queue;
  /** @type {HandlerRegistry} */
  #registry;
  /** @type {Logger} */
  #logger;
  /** @type {string[]} */
  #queues;
  /** @type {number} */
  #concurrency;
  /** @type {number} */
  #leaseTtlMs;
  /** @type {number} */
  #heartbeatIntervalMs;
  /** @type {number} */
  #pollIntervalMs;
  /** @type {number} */
  #retryBaseMs;
  /** @type {number} */
  #retryMaxMs;
  /** @type {boolean} */
  #retryJitter;
  /** @type {() => number} */
  #random;
  /** @type {Record<string, number>} */
  #typeConcurrencyLimits;
  /** @type {ReturnType<import('@flowforge/shared').createMetrics> | null} */
  #metrics;

  /** @type {Set<Promise<void>>} */
  #inFlight = new Set();
  /** @type {boolean} */
  #stopping = false;
  /** @type {Promise<void> | null} */
  #loopPromise = null;
  /** @type {NodeJS.Timeout | null} */
  #workerHbTimer = null;
  /** @type {(() => void) | null} */
  #wakeSleep = null;
  /** @type {number} */
  #pollCycle = 0;

  /**
   * @param {{
   *   workerId: string,
   *   db: DbPool,
   *   queue: RedisQueue,
   *   registry: HandlerRegistry,
   *   logger: Logger,
   *   queues?: string[],
   *   concurrency?: number,
   *   leaseTtlMs?: number,
   *   heartbeatIntervalMs?: number,
   *   pollIntervalMs?: number,
   *   retryBaseMs?: number,
   *   retryMaxMs?: number,
   *   retryJitter?: boolean,
   *   random?: () => number,
   *   typeConcurrencyLimits?: Record<string, number>,
   *   metrics?: ReturnType<import('@flowforge/shared').createMetrics> | null,
   * }} options
   */
  constructor({
    workerId,
    db,
    queue,
    registry,
    logger,
    queues = ['default'],
    concurrency = 10,
    leaseTtlMs = 30_000,
    heartbeatIntervalMs = 5_000,
    pollIntervalMs = 200,
    retryBaseMs = 1_000,
    retryMaxMs = 60_000,
    retryJitter = true,
    random = Math.random,
    typeConcurrencyLimits = {},
    metrics = null,
  }) {
    this.#workerId = workerId;
    this.#db = db;
    this.#queue = queue;
    this.#registry = registry;
    this.#logger = logger.child({ worker_id: workerId });
    this.#queues = queues;
    this.#concurrency = concurrency;
    this.#leaseTtlMs = leaseTtlMs;
    this.#heartbeatIntervalMs = heartbeatIntervalMs;
    this.#pollIntervalMs = pollIntervalMs;
    this.#retryBaseMs = retryBaseMs;
    this.#retryMaxMs = retryMaxMs;
    this.#retryJitter = retryJitter;
    this.#random = random;
    this.#typeConcurrencyLimits = typeConcurrencyLimits;
    this.#metrics = metrics;
  }

  /** @returns {number} */
  get activeCount() {
    return this.#inFlight.size;
  }

  /** Start polling queues and emitting worker heartbeats. */
  start() {
    if (this.#loopPromise) return;
    this.#stopping = false;

    void this.#emitWorkerHeartbeat();
    this.#workerHbTimer = setInterval(() => {
      void this.#emitWorkerHeartbeat();
    }, this.#heartbeatIntervalMs);
    this.#workerHbTimer.unref();

    this.#loopPromise = this.#runLoop();
    this.#logger.info(
      { queues: this.#queues, concurrency: this.#concurrency, leaseTtlMs: this.#leaseTtlMs },
      'worker loop started',
    );
  }

  /**
   * Stop pulling new jobs and wait for all in-flight jobs to finish.
   * @returns {Promise<void>}
   */
  async stop() {
    this.#stopping = true;
    this.#wakeSleep?.();
    if (this.#workerHbTimer) {
      clearInterval(this.#workerHbTimer);
      this.#workerHbTimer = null;
    }

    await this.#loopPromise;
    this.#loopPromise = null;

    if (this.#inFlight.size > 0) {
      this.#logger.info({ inFlight: this.#inFlight.size }, 'draining in-flight jobs');
      await Promise.allSettled([...this.#inFlight]);
    }

    try {
      await this.#queue.unregisterWorker(this.#workerId);
    } catch (err) {
      this.#logger.warn({ err }, 'failed to unregister worker heartbeat');
    }
    this.#logger.info('worker stopped cleanly');
  }

  async #emitWorkerHeartbeat() {
    if (this.#stopping) return;
    try {
      await this.#queue.heartbeatWorker({
        workerId: this.#workerId,
        activeJobs: this.#inFlight.size,
        concurrency: this.#concurrency,
      });
    } catch (err) {
      this.#logger.warn({ err }, 'worker heartbeat failed');
    }
  }

  /**
   * Build priority-ordered ready keys with weighted anti-starvation rotation (5:3:2):
   * - Cycles 0..4: high -> normal -> low
   * - Cycles 5..7: normal -> high -> low
   * - Cycles 8..9: low -> normal -> high
   * Ensures high priority jumps the queue while preventing normal/low starvation.
   * @returns {string[]}
   */
  #readyKeysForCycle() {
    this.#pollCycle = (this.#pollCycle + 1) % 10;
    /** @type {Array<'high' | 'normal' | 'low'>} */
    const priorities =
      this.#pollCycle < 5
        ? ['high', 'normal', 'low']
        : this.#pollCycle < 8
          ? ['normal', 'high', 'low']
          : ['low', 'normal', 'high'];
    /** @type {string[]} */
    const keys = [];
    for (const priority of priorities) {
      for (const q of this.#queues) {
        keys.push(this.#queue.readyKey(q, priority));
      }
    }
    return keys;
  }

  async #runLoop() {
    while (!this.#stopping) {
      try {
        await this.#queue.promoteDelayed(50);
        while (!this.#stopping && this.#inFlight.size < this.#concurrency) {
          const leaseToken = randomUUID();
          const jobId = await this.#queue.dequeue({
            readyKeys: this.#readyKeysForCycle(),
            workerId: this.#workerId,
            leaseToken,
            leaseTtlMs: this.#leaseTtlMs,
          });

          if (!jobId) break;

          const task = this.#executeJob(jobId, leaseToken).finally(() => {
            this.#inFlight.delete(task);
            this.#wakeSleep?.();
          });
          this.#inFlight.add(task);
        }
      } catch (err) {
        this.#logger.error({ err }, 'worker dequeue error');
      }

      if (this.#stopping) break;

      if (this.#inFlight.size >= this.#concurrency) {
        await Promise.race([...this.#inFlight, this.#sleep(this.#pollIntervalMs)]);
      } else {
        await this.#sleep(this.#pollIntervalMs);
      }
    }
  }

  /**
   * @param {number} ms
   * @returns {Promise<void>}
   */
  #sleep(ms) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#wakeSleep = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#wakeSleep = done;
    });
  }

  /**
   * Claim a dequeued job in Postgres, run its handler with lease renewal, and persist outcome.
   * @param {string} jobId
   * @param {string} leaseToken
   * @returns {Promise<void>}
   */
  async #executeJob(jobId, leaseToken) {
    let acquiredTypeSlot = null;
    if (Object.keys(this.#typeConcurrencyLimits).length > 0) {
      const { rows } = await this.#db.query('SELECT id, type, queue, priority, status FROM jobs WHERE id = $1', [
        jobId,
      ]);
      const meta = rows[0];
      if (!meta) {
        await this.#safeAck(jobId, leaseToken);
        return;
      }
      const typeLimit = this.#typeConcurrencyLimits[meta.type];
      if (typeLimit !== undefined) {
        const acquired = await this.#queue.acquireTypeSlot({
          jobType: meta.type,
          jobId,
          limit: typeLimit,
          leaseTtlMs: this.#leaseTtlMs,
        });
        if (!acquired) {
          // Defer briefly without burning an attempt in job_attempts
          await this.#queue.scheduleRetry({
            jobId,
            queue: meta.queue,
            priority: meta.priority,
            workerId: this.#workerId,
            leaseToken,
            delayMs: 75,
          });
          return;
        }
        acquiredTypeSlot = meta.type;
      }
    }

    const job = await this.#claimJob(jobId);
    if (!job) {
      if (acquiredTypeSlot) {
        await this.#queue.releaseTypeSlot({ jobType: acquiredTypeSlot, jobId }).catch(() => undefined);
      }
      // Job was cancelled or already claimed/terminal: release the Redis entry cleanly.
      await this.#safeAck(jobId, leaseToken);
      return;
    }

    const log = this.#logger.child({
      job_id: job.id,
      correlation_id: job.correlation_id ?? null,
      queue: job.queue,
      type: job.type,
      attempt: job.attempts,
      lease_version: job.lease_version,
    });

    const handler = this.#registry.get(job.type);
    if (!handler) {
      await this.#recordFailure({
        job,
        leaseToken,
        durationMs: 0,
        attemptStatus: 'FAILED',
        errorCode: 'UNKNOWN_JOB_TYPE',
        errorMessage: `No handler registered for job type "${job.type}"`,
        errorStack: null,
        retryable: false,
        cancelled: false,
        log,
      });
      return;
    }

    const ac = new AbortController();
    let timedOut = false;
    let leaseLost = false;
    let cancelled = false;

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, job.timeout_ms);
    timeoutTimer.unref();

    const hbTimer = setInterval(() => {
      void (async () => {
        try {
          const ok = await this.#queue.renewLease({
            jobId: job.id,
            workerId: this.#workerId,
            leaseToken,
            leaseTtlMs: this.#leaseTtlMs,
          });
          if (!ok) {
            this.#metrics?.lockFailures.inc({ source: 'redis_token_mismatch' });
            leaseLost = true;
            ac.abort();
            return;
          }
          const { rows } = await this.#db.query(
            `UPDATE jobs
             SET lease_expires_at = now() + ($1 || ' milliseconds')::interval
             WHERE id = $2 AND lease_version = $3
             RETURNING cancel_requested`,
            [this.#leaseTtlMs, job.id, job.lease_version],
          );
          if (rows.length === 0) {
            this.#metrics?.lockFailures.inc({ source: 'stale_lease_db' });
            leaseLost = true;
            ac.abort();
          } else if (rows[0].cancel_requested) {
            cancelled = true;
            ac.abort();
          } else if (acquiredTypeSlot) {
            await this.#queue.renewTypeSlot({ jobType: acquiredTypeSlot, jobId: job.id, leaseTtlMs: this.#leaseTtlMs });
          }
        } catch (err) {
          log.warn({ err }, 'job lease heartbeat failed');
        }
      })();
    }, this.#heartbeatIntervalMs);
    hbTimer.unref();

    const startedPerf = performance.now();
    try {
      const result = await handler(job.payload ?? {}, {
        jobId: job.id,
        tenantId: job.tenant_id,
        queue: job.queue,
        type: job.type,
        attempt: job.attempts,
        leaseVersion: job.lease_version,
        workerId: this.#workerId,
        signal: ac.signal,
        logger: log,
      });

      if (leaseLost) {
        log.warn('lease lost during execution; discarding result');
        return;
      }

      const durationMs = Math.max(0, Math.round(performance.now() - startedPerf));
      const committed = await this.#recordSuccess(job, result ?? {}, durationMs);
      if (!committed) {
        this.#metrics?.lockFailures.inc({ source: 'stale_lease_db' });
        log.warn('stale lease_version rejected on completion; discarding');
        return;
      }

      await this.#safeAck(job.id, leaseToken);
      this.#metrics?.jobsCompleted.inc({ queue: job.queue, type: job.type });
      this.#metrics?.jobDurationSeconds.observe({ queue: job.queue, type: job.type }, durationMs / 1000);
      log.info({ durationMs }, 'job completed');
    } catch (err) {
      if (leaseLost) {
        log.warn('lease lost during failed execution; discarding error write');
        return;
      }

      const durationMs = Math.max(0, Math.round(performance.now() - startedPerf));
      const errorCode =
        timedOut
          ? 'JOB_TIMEOUT'
          : cancelled
            ? 'JOB_CANCELLED'
            : err instanceof JobExecutionError
              ? err.code
              : 'HANDLER_ERROR';
      const errorMessage = err instanceof Error ? err.message : String(err);
      const errorStack = err instanceof Error ? (err.stack ?? null) : null;
      const retryable = err instanceof JobExecutionError ? err.retryable : true;
      const response = err instanceof JobExecutionError ? err.response : null;

      await this.#recordFailure({
        job,
        leaseToken,
        durationMs,
        attemptStatus: cancelled ? 'CANCELLED' : timedOut ? 'TIMED_OUT' : 'FAILED',
        errorCode,
        errorMessage,
        errorStack,
        response,
        retryable,
        cancelled,
        log,
      });
    } finally {
      clearTimeout(timeoutTimer);
      clearInterval(hbTimer);
      if (acquiredTypeSlot) {
        await this.#queue.releaseTypeSlot({ jobType: acquiredTypeSlot, jobId: job.id }).catch(() => undefined);
      }
    }
  }

  /**
   * Atomically transition a job to `RUNNING` in Postgres and open a `job_attempts` row.
   * @param {string} jobId
   */
  async #claimJob(jobId) {
    return withTransaction(this.#db, async (client) => {
      const { rows } = await client.query(
        `UPDATE jobs
         SET status = 'RUNNING',
             locked_by = $1,
             lease_expires_at = now() + ($2 || ' milliseconds')::interval,
             lease_version = lease_version + 1,
             attempts = attempts + 1,
             started_at = COALESCE(started_at, now())
         WHERE id = $3
           AND status IN ('QUEUED', 'PENDING', 'RETRY_WAIT')
           AND cancel_requested = false
         RETURNING *`,
        [this.#workerId, this.#leaseTtlMs, jobId],
      );

      const job = rows[0];
      if (!job) return null;

      await client.query(
        `UPDATE job_attempts
         SET status = 'LEASE_EXPIRED',
             finished_at = now(),
             duration_ms = 0,
             error_message = 'superseded by new claim'
         WHERE job_id = $1 AND status = 'RUNNING'`,
        [job.id],
      );

      await client.query(
        `INSERT INTO job_attempts (job_id, attempt_number, lease_version, worker_id, status)
         VALUES ($1, $2, $3, $4, 'RUNNING')`,
        [job.id, job.attempts, job.lease_version, this.#workerId],
      );

      return job;
    });
  }

  /**
   * @param {Record<string, unknown>} job
   * @param {Record<string, unknown>} result
   * @param {number} durationMs
   * @returns {Promise<boolean>}
   */
  async #recordSuccess(job, result, durationMs) {
    return withTransaction(this.#db, async (client) => {
      const updated = await client.query(
        `UPDATE jobs
         SET status = 'COMPLETED',
             result = $1::jsonb,
             finished_at = now(),
             locked_by = NULL,
             lease_expires_at = NULL
         WHERE id = $2 AND lease_version = $3
         RETURNING id`,
        [JSON.stringify(result), job.id, job.lease_version],
      );
      if (updated.rowCount === 0) return false;

      const attemptResponse =
        result && typeof result === 'object' && 'response' in result && result.response && typeof result.response === 'object'
          ? result.response
          : null;

      await client.query(
        `UPDATE job_attempts
         SET status = 'SUCCEEDED',
             finished_at = now(),
             duration_ms = $1,
             response = $4::jsonb
         WHERE job_id = $2 AND lease_version = $3`,
        [durationMs, job.id, job.lease_version, attemptResponse ? JSON.stringify(attemptResponse) : null],
      );
      await advanceWorkflowOnParentOutcome(client, { jobId: String(job.id), outcome: 'COMPLETED' });
      return true;
    });
  }

  /**
   * @param {{
   *   job: Record<string, unknown>,
   *   leaseToken: string,
   *   durationMs: number,
   *   attemptStatus: 'FAILED' | 'TIMED_OUT' | 'CANCELLED',
   *   errorCode: string,
   *   errorMessage: string,
   *   errorStack: string | null,
   *   response?: Record<string, unknown> | null,
   *   retryable: boolean,
   *   cancelled: boolean,
   *   log: Logger,
   * }} params
   */
  async #recordFailure({
    job,
    leaseToken,
    durationMs,
    attemptStatus,
    errorCode,
    errorMessage,
    errorStack,
    response = null,
    retryable,
    cancelled,
    log,
  }) {
    const canRetry = !cancelled && retryable && Number(job.attempts) < Number(job.max_attempts);
    const nextStatus = cancelled ? 'CANCELLED' : canRetry ? 'RETRY_WAIT' : 'DEAD_LETTER';
    const backoff = canRetry
      ? calculateBackoffDelay(Number(job.attempts), {
          baseDelayMs: this.#retryBaseMs,
          maxDelayMs: this.#retryMaxMs,
          jitter: this.#retryJitter,
          random: this.#random,
        })
      : null;

    const committed = await withTransaction(this.#db, async (client) => {
      const updated = await client.query(
        `UPDATE jobs
         SET status = $1,
             last_error = $2,
             finished_at = CASE WHEN $1 IN ('CANCELLED', 'DEAD_LETTER') THEN now() ELSE NULL END,
             run_at = CASE WHEN $1 = 'RETRY_WAIT' THEN now() + ($5 || ' milliseconds')::interval ELSE run_at END,
             locked_by = NULL,
             lease_expires_at = NULL
         WHERE id = $3 AND lease_version = $4
         RETURNING id`,
        [nextStatus, `${errorCode}: ${errorMessage}`, job.id, job.lease_version, backoff?.delayMs ?? 0],
      );
      if (updated.rowCount === 0) return false;

      await client.query(
        `UPDATE job_attempts
         SET status = $1,
             error_code = $2,
             error_message = $3,
             error_stack = $4,
             finished_at = now(),
             duration_ms = $5,
             response = $8::jsonb
         WHERE job_id = $6 AND lease_version = $7`,
        [
          attemptStatus,
          errorCode,
          errorMessage,
          errorStack,
          durationMs,
          job.id,
          job.lease_version,
          response ? JSON.stringify(response) : null,
        ],
      );
      if (nextStatus === 'DEAD_LETTER' || nextStatus === 'CANCELLED') {
        await advanceWorkflowOnParentOutcome(client, { jobId: String(job.id), outcome: nextStatus });
      }
      return true;
    });

    if (!committed) {
      this.#metrics?.lockFailures.inc({ source: 'stale_lease_db' });
      log.warn('stale lease_version rejected on failure; discarding');
      return;
    }

    this.#metrics?.jobsFailed.inc({ queue: String(job.queue), type: String(job.type), error_code: errorCode });
    this.#metrics?.jobDurationSeconds.observe({ queue: String(job.queue), type: String(job.type) }, durationMs / 1000);

    if (canRetry && backoff) {
      this.#metrics?.jobsRetried.inc({ queue: String(job.queue), type: String(job.type) });
      try {
        await this.#queue.scheduleRetry({
          jobId: String(job.id),
          queue: String(job.queue),
          priority: /** @type {'high' | 'normal' | 'low'} */ (job.priority),
          workerId: this.#workerId,
          leaseToken,
          delayMs: backoff.delayMs,
        });
      } catch (err) {
        log.warn({ err }, 'failed to schedule retry in Redis; reconciler will recover');
      }
      log.warn(
        { nextStatus, delayMs: backoff.delayMs, capMs: backoff.capMs, errorCode, errorMessage, durationMs },
        'job scheduled for retry',
      );
      return;
    }

    await this.#safeAck(String(job.id), leaseToken);
    if (nextStatus === 'DEAD_LETTER') {
      this.#metrics?.jobsDead.inc({ queue: String(job.queue), type: String(job.type) });
      try {
        await this.#queue.pushDlq(String(job.id));
      } catch (err) {
        log.warn({ err }, 'failed to push job to Redis DLQ ZSET');
      }
    }
    log.warn({ nextStatus, errorCode, errorMessage, durationMs }, 'job attempt did not succeed');
  }

  /**
   * @param {string} jobId
   * @param {string} leaseToken
   */
  async #safeAck(jobId, leaseToken) {
    try {
      const acked = await this.#queue.ack({ jobId, workerId: this.#workerId, leaseToken });
      if (!acked) {
        this.#metrics?.lockFailures.inc({ source: 'redis_token_mismatch' });
      }
    } catch (err) {
      this.#logger.warn({ err, job_id: jobId }, 'failed to ack job in Redis');
    }
  }
}
