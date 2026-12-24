import { withTransaction } from '../db/pool.js';

/** @typedef {import('../db/pool.js').DbPool} DbPool */
/** @typedef {import('../logger.js').Logger} Logger */
/** @typedef {import('./redis-queue.js').RedisQueue} RedisQueue */

/**
 * Polls unpublished `outbox_events` from PostgreSQL and pushes jobs into Redis.
 * Uses `FOR UPDATE SKIP LOCKED` so multiple workers/relays can run safely in parallel.
 */
export class OutboxRelay {
  /** @type {DbPool} */
  #db;
  /** @type {RedisQueue} */
  #queue;
  /** @type {Logger} */
  #logger;
  /** @type {number} */
  #batchSize;
  /** @type {number} */
  #pollIntervalMs;
  /** @type {boolean} */
  #stopping = false;
  /** @type {Promise<void> | null} */
  #loopPromise = null;

  /**
   * @param {{
   *   db: DbPool,
   *   queue: RedisQueue,
   *   logger: Logger,
   *   batchSize?: number,
   *   pollIntervalMs?: number,
   * }} options
   */
  constructor({ db, queue, logger, batchSize = 50, pollIntervalMs = 200 }) {
    this.#db = db;
    this.#queue = queue;
    this.#logger = logger.child({ component: 'outbox-relay' });
    this.#batchSize = batchSize;
    this.#pollIntervalMs = pollIntervalMs;
  }

  /**
   * Run one relay tick: promote due delayed jobs and publish pending outbox events.
   * @returns {Promise<{ relayed: number, promoted: number }>}
   */
  async tick() {
    const promoted = await this.#queue.promoteDelayed(this.#batchSize);

    const relayed = await withTransaction(this.#db, async (client) => {
      const { rows } = await client.query(
        `SELECT o.id AS outbox_id, o.job_id, o.event_type, j.queue, j.priority, j.run_at, j.status, j.correlation_id
         FROM outbox_events o
         JOIN jobs j ON j.id = o.job_id
         WHERE o.published_at IS NULL
         ORDER BY o.id ASC
         LIMIT $1
         FOR UPDATE OF o SKIP LOCKED`,
        [this.#batchSize],
      );

      if (rows.length === 0) return 0;

      let count = 0;
      for (const row of rows) {
        if (row.status === 'PENDING' || row.status === 'QUEUED' || row.status === 'RETRY_WAIT') {
          await this.#queue.enqueue({
            jobId: row.job_id,
            queue: row.queue,
            priority: row.priority,
            runAt: row.run_at,
          });
          this.#logger.debug(
            { job_id: row.job_id, correlation_id: row.correlation_id, event_type: row.event_type, queue: row.queue },
            'outbox relayed job to Redis',
          );
        }

        await client.query(
          `UPDATE outbox_events
           SET published_at = now(),
               publish_attempts = publish_attempts + 1,
               last_error = NULL
           WHERE id = $1`,
          [row.outbox_id],
        );

        if (row.status === 'PENDING') {
          await client.query(
            `UPDATE jobs SET status = 'QUEUED' WHERE id = $1 AND status = 'PENDING'`,
            [row.job_id],
          );
        }

        count += 1;
      }
      return count;
    });

    if (relayed > 0 || promoted > 0) {
      this.#logger.debug({ relayed, promoted }, 'outbox relay tick complete');
    }
    return { relayed, promoted };
  }

  /** Start the background polling loop. */
  start() {
    if (this.#loopPromise) return;
    this.#stopping = false;
    this.#loopPromise = this.#runLoop();
  }

  /** Stop the polling loop and wait for any active tick to finish. */
  async stop() {
    this.#stopping = true;
    await this.#loopPromise;
    this.#loopPromise = null;
  }

  async #runLoop() {
    while (!this.#stopping) {
      let didWork = false;
      try {
        const { relayed, promoted } = await this.tick();
        didWork = relayed >= this.#batchSize || promoted >= this.#batchSize;
      } catch (err) {
        this.#logger.error({ err }, 'outbox relay tick failed');
      }
      if (!didWork && !this.#stopping) {
        await new Promise((resolve) => setTimeout(resolve, this.#pollIntervalMs));
      }
    }
  }
}
