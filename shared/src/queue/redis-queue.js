/**
 * Redis-backed distributed queue primitives using atomic Lua scripts.
 * Zero queue libraries (no BullMQ/Bull/Agenda) — every state transition in Redis is explicit.
 */

const DEFAULT_PREFIX = 'ff';

/**
 * @param {string} queue
 * @param {'high' | 'normal' | 'low'} priority
 * @param {string} [prefix='ff']
 * @returns {string}
 */
export function readyQueueKey(queue, priority, prefix = DEFAULT_PREFIX) {
  return `${prefix}:queue:ready:${queue}:${priority}`;
}

export const DELAYED_QUEUE_KEY = `${DEFAULT_PREFIX}:queue:delayed`;
export const PROCESSING_QUEUE_KEY = `${DEFAULT_PREFIX}:queue:processing`;
export const DLQ_KEY = `${DEFAULT_PREFIX}:queue:dlq`;
export const LEASE_KEY_PREFIX = `${DEFAULT_PREFIX}:lease:`;
export const DEDUPE_KEY_PREFIX = `${DEFAULT_PREFIX}:dedupe:`;
export const WORKER_HB_PREFIX = `${DEFAULT_PREFIX}:worker:hb:`;
export const ACTIVE_WORKERS_KEY = `${DEFAULT_PREFIX}:workers:active`;

/**
 * Enqueue a job atomically:
 * - Dedupe via `<prefix>:dedupe:<jobId>` so outbox relay retries cannot double-push.
 * - If runAtMs <= Redis server time, push to ready LIST; otherwise add to delayed ZSET.
 *
 * KEYS: [dedupeKey, readyKey, delayedKey]
 * ARGV: [jobId, delayedMember, runAtMs, dedupeTtlSeconds]
 * Returns: 1 if enqueued, 0 if already queued/active.
 */
const ENQUEUE_LUA = `
local dedupeKey = KEYS[1]
local readyKey = KEYS[2]
local delayedKey = KEYS[3]
local jobId = ARGV[1]
local delayedMember = ARGV[2]
local runAtMs = tonumber(ARGV[3])
local dedupeTtl = tonumber(ARGV[4])

local inserted = redis.call('SET', dedupeKey, '1', 'NX', 'EX', dedupeTtl)
if not inserted then
  return 0
end

local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

if runAtMs <= nowMs then
  redis.call('RPUSH', readyKey, jobId)
else
  redis.call('ZADD', delayedKey, runAtMs, delayedMember)
end

return 1
`;

/**
 * Atomically pop one job from the first non-empty ready list, move it to `processing` ZSET
 * scored by `nowMs + leaseTtlMs`, and write `<prefix>:lease:<jobId>`.
 *
 * KEYS: [processingKey, ...readyKeys]
 * ARGV: [leasePrefix, leaseValue, leaseTtlMs]
 * Returns: jobId or nil.
 */
const DEQUEUE_LUA = `
local processingKey = KEYS[1]
local leasePrefix = ARGV[1]
local leaseValue = ARGV[2]
local leaseTtlMs = tonumber(ARGV[3])

local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

for i = 2, #KEYS do
  local jobId = redis.call('LPOP', KEYS[i])
  if jobId then
    redis.call('ZADD', processingKey, nowMs + leaseTtlMs, jobId)
    redis.call('SET', leasePrefix .. jobId, leaseValue, 'PX', leaseTtlMs)
    return jobId
  end
end

return nil
`;

/**
 * Extend lease ONLY if the caller still owns the current lease token.
 *
 * KEYS: [processingKey, leaseKey]
 * ARGV: [jobId, expectedLeaseValue, leaseTtlMs]
 * Returns: 1 if renewed, 0 if lease was lost/expired.
 */
const RENEW_LEASE_LUA = `
local processingKey = KEYS[1]
local leaseKey = KEYS[2]
local jobId = ARGV[1]
local expectedValue = ARGV[2]
local leaseTtlMs = tonumber(ARGV[3])

local current = redis.call('GET', leaseKey)
if current ~= expectedValue then
  return 0
end

local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

redis.call('PEXPIRE', leaseKey, leaseTtlMs)
redis.call('ZADD', processingKey, nowMs + leaseTtlMs, jobId)
return 1
`;

/**
 * Acknowledge job completion/termination ONLY if the caller still owns the lease token.
 * Prevents a zombie worker from deleting a newer worker's active lease.
 *
 * KEYS: [processingKey, leaseKey, dedupeKey]
 * ARGV: [jobId, expectedLeaseValue]
 * Returns: 1 if acked, 0 if lease token mismatched.
 */
const ACK_LUA = `
local processingKey = KEYS[1]
local leaseKey = KEYS[2]
local dedupeKey = KEYS[3]
local jobId = ARGV[1]
local expectedValue = ARGV[2]

local current = redis.call('GET', leaseKey)
if current ~= expectedValue then
  return 0
end

redis.call('DEL', leaseKey)
redis.call('ZREM', processingKey, jobId)
redis.call('DEL', dedupeKey)
return 1
`;

/**
 * Move due jobs (score <= Redis server time) from delayed ZSET to their ready LISTs.
 * Delayed members are encoded as `<queue>:<priority>:<jobId>`.
 *
 * KEYS: [delayedKey]
 * ARGV: [readyPrefix, batchSize]
 * Returns: count of promoted jobs.
 */
const PROMOTE_DELAYED_LUA = `
local delayedKey = KEYS[1]
local readyPrefix = ARGV[1]
local batchSize = tonumber(ARGV[2])

local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local members = redis.call('ZRANGEBYSCORE', delayedKey, '-inf', nowMs, 'LIMIT', 0, batchSize)
if #members == 0 then
  return 0
end

for _, member in ipairs(members) do
  local queue, priority, jobId = string.match(member, '^([^:]+):([^:]+):(.+)$')
  if queue and priority and jobId then
    redis.call('RPUSH', readyPrefix .. queue .. ':' .. priority, jobId)
  end
  redis.call('ZREM', delayedKey, member)
end

return #members
`;

/**
 * Atomically ack the current lease AND schedule the job into the delayed ZSET using Redis server TIME.
 *
 * KEYS: [processingKey, leaseKey, dedupeKey, delayedKey]
 * ARGV: [jobId, expectedLeaseValue, delayedMember, delayMs, dedupeTtlSeconds]
 * Returns: 1 if scheduled, 0 if lease token mismatched.
 */
const SCHEDULE_RETRY_LUA = `
local processingKey = KEYS[1]
local leaseKey = KEYS[2]
local dedupeKey = KEYS[3]
local delayedKey = KEYS[4]
local jobId = ARGV[1]
local expectedValue = ARGV[2]
local delayedMember = ARGV[3]
local delayMs = tonumber(ARGV[4])
local dedupeTtl = tonumber(ARGV[5])

local current = redis.call('GET', leaseKey)
if current ~= expectedValue then
  return 0
end

local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

redis.call('DEL', leaseKey)
redis.call('ZREM', processingKey, jobId)
redis.call('SET', dedupeKey, '1', 'EX', dedupeTtl)
redis.call('ZADD', delayedKey, nowMs + delayMs, delayedMember)
return 1
`;

/**
 * Self-healing per-job-type concurrency limiter using a ZSET scored by expiry timestamp.
 * Expired slots (e.g. from SIGKILLed workers) are pruned automatically on every acquire.
 *
 * KEYS: [typeConcurrencyKey]
 * ARGV: [jobId, limit, leaseTtlMs]
 * Returns: 1 if slot acquired, 0 if limit reached.
 */
const ACQUIRE_TYPE_SLOT_LUA = `
local key = KEYS[1]
local jobId = ARGV[1]
local limit = tonumber(ARGV[2])
local ttlMs = tonumber(ARGV[3])

local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

redis.call('ZREMRANGEBYSCORE', key, '-inf', nowMs)

if redis.call('ZSCORE', key, jobId) then
  redis.call('ZADD', key, nowMs + ttlMs, jobId)
  return 1
end

if redis.call('ZCARD', key) >= limit then
  return 0
end

redis.call('ZADD', key, nowMs + ttlMs, jobId)
return 1
`;

/**
 * Renew a per-job-type concurrency slot while the job is running.
 * KEYS: [typeConcurrencyKey]
 * ARGV: [jobId, leaseTtlMs]
 */
const RENEW_TYPE_SLOT_LUA = `
local key = KEYS[1]
local jobId = ARGV[1]
local ttlMs = tonumber(ARGV[2])

local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

if redis.call('ZSCORE', key, jobId) then
  redis.call('ZADD', key, nowMs + ttlMs, jobId)
  return 1
end
return 0
`;

export class RedisQueue {
  /** @type {import('ioredis').Redis} */
  #redis;
  /** @type {string} */
  #prefix;

  /**
   * @param {import('ioredis').Redis} redis
   * @param {{ keyPrefix?: string }} [options]
   */
  constructor(redis, options = {}) {
    this.#redis = redis;
    this.#prefix = options.keyPrefix ?? DEFAULT_PREFIX;
  }

  /** @returns {string} */
  get prefix() {
    return this.#prefix;
  }

  /** @returns {string} */
  get delayedKey() {
    return `${this.#prefix}:queue:delayed`;
  }

  /** @returns {string} */
  get processingKey() {
    return `${this.#prefix}:queue:processing`;
  }

  /** @returns {string} */
  get dlqKey() {
    return `${this.#prefix}:queue:dlq`;
  }

  /** @returns {string} */
  get activeWorkersKey() {
    return `${this.#prefix}:workers:active`;
  }

  /**
   * @param {string} queue
   * @param {'high' | 'normal' | 'low'} priority
   * @returns {string}
   */
  readyKey(queue, priority) {
    return readyQueueKey(queue, priority, this.#prefix);
  }

  /**
   * @param {string} jobId
   * @returns {string}
   */
  leaseKey(jobId) {
    return `${this.#prefix}:lease:${jobId}`;
  }

  /**
   * @param {string} workerId
   * @returns {string}
   */
  workerHbKey(workerId) {
    return `${this.#prefix}:worker:hb:${workerId}`;
  }

  /**
   * Enqueue a job into Redis ready LIST (or delayed ZSET if `runAt` is in the future).
   * @param {{
   *   jobId: string,
   *   queue: string,
   *   priority: 'high' | 'normal' | 'low',
   *   runAt?: Date | string,
   *   dedupeTtlSeconds?: number,
   * }} params
   * @returns {Promise<boolean>} true if enqueued, false if deduped.
   */
  async enqueue({ jobId, queue, priority, runAt, dedupeTtlSeconds = 86_400 }) {
    const runAtMs = runAt ? new Date(runAt).getTime() : 0;
    const readyKey = this.readyKey(queue, priority);
    const dedupeKey = `${this.#prefix}:dedupe:${jobId}`;
    const delayedMember = `${queue}:${priority}:${jobId}`;

    const res = await this.#redis.eval(
      ENQUEUE_LUA,
      3,
      dedupeKey,
      readyKey,
      this.delayedKey,
      jobId,
      delayedMember,
      String(runAtMs),
      String(dedupeTtlSeconds),
    );
    return Number(res) === 1;
  }

  /**
   * Atomically pop one job from the given ready queue keys and acquire its Redis lease.
   * @param {{
   *   readyKeys: string[],
   *   workerId: string,
   *   leaseToken: string,
   *   leaseTtlMs: number,
   * }} params
   * @returns {Promise<string | null>}
   */
  async dequeue({ readyKeys, workerId, leaseToken, leaseTtlMs }) {
    if (readyKeys.length === 0) return null;
    const leaseValue = `${workerId}:${leaseToken}`;
    const res = await this.#redis.eval(
      DEQUEUE_LUA,
      1 + readyKeys.length,
      this.processingKey,
      ...readyKeys,
      `${this.#prefix}:lease:`,
      leaseValue,
      String(leaseTtlMs),
    );
    return typeof res === 'string' ? res : null;
  }

  /**
   * Extend an active Redis lease if the caller still holds the matching token.
   * @param {{ jobId: string, workerId: string, leaseToken: string, leaseTtlMs: number }} params
   * @returns {Promise<boolean>}
   */
  async renewLease({ jobId, workerId, leaseToken, leaseTtlMs }) {
    const leaseKey = this.leaseKey(jobId);
    const leaseValue = `${workerId}:${leaseToken}`;
    const res = await this.#redis.eval(
      RENEW_LEASE_LUA,
      2,
      this.processingKey,
      leaseKey,
      jobId,
      leaseValue,
      String(leaseTtlMs),
    );
    return Number(res) === 1;
  }

  /**
   * Acknowledge a job (remove lease, processing entry, and dedupe marker) if token matches.
   * @param {{ jobId: string, workerId: string, leaseToken: string }} params
   * @returns {Promise<boolean>}
   */
  async ack({ jobId, workerId, leaseToken }) {
    const leaseKey = this.leaseKey(jobId);
    const dedupeKey = `${this.#prefix}:dedupe:${jobId}`;
    const leaseValue = `${workerId}:${leaseToken}`;
    const res = await this.#redis.eval(
      ACK_LUA,
      3,
      this.processingKey,
      leaseKey,
      dedupeKey,
      jobId,
      leaseValue,
    );
    return Number(res) === 1;
  }

  /**
   * @param {string} jobType
   * @returns {string}
   */
  typeConcurrencyKey(jobType) {
    return `${this.#prefix}:concurrency:type:${jobType}`;
  }

  /**
   * Acquire a cluster-wide concurrency slot for a job type.
   * @param {{ jobType: string, jobId: string, limit: number, leaseTtlMs: number }} params
   * @returns {Promise<boolean>}
   */
  async acquireTypeSlot({ jobType, jobId, limit, leaseTtlMs }) {
    const res = await this.#redis.eval(
      ACQUIRE_TYPE_SLOT_LUA,
      1,
      this.typeConcurrencyKey(jobType),
      jobId,
      String(limit),
      String(leaseTtlMs),
    );
    return Number(res) === 1;
  }

  /**
   * Renew a cluster-wide concurrency slot during job execution.
   * @param {{ jobType: string, jobId: string, leaseTtlMs: number }} params
   * @returns {Promise<boolean>}
   */
  async renewTypeSlot({ jobType, jobId, leaseTtlMs }) {
    const res = await this.#redis.eval(
      RENEW_TYPE_SLOT_LUA,
      1,
      this.typeConcurrencyKey(jobType),
      jobId,
      String(leaseTtlMs),
    );
    return Number(res) === 1;
  }

  /**
   * Release a cluster-wide concurrency slot on job completion/failure.
   * @param {{ jobType: string, jobId: string }} params
   * @returns {Promise<void>}
   */
  async releaseTypeSlot({ jobType, jobId }) {
    await this.#redis.zrem(this.typeConcurrencyKey(jobType), jobId);
  }

  /**
   * Find job IDs in `processing` ZSET whose Redis lease score has expired (using Redis TIME).
   * Catches workers killed between `dequeue.lua` and Postgres `#claimJob`.
   * @param {number} [limit=100]
   * @returns {Promise<string[]>}
   */
  async getExpiredProcessing(limit = 100) {
    const [sec, usec] = await this.#redis.time();
    const nowMs = Number(sec) * 1000 + Math.floor(Number(usec) / 1000);
    return this.#redis.zrangebyscore(this.processingKey, '-inf', nowMs, 'LIMIT', 0, limit);
  }

  /**
   * Force-clear Redis lease/processing/dedupe state for a job being reclaimed by the Reaper.
   * @param {string} jobId
   * @returns {Promise<void>}
   */
  async reclaimLease(jobId) {
    await this.#redis
      .multi()
      .del(this.leaseKey(jobId))
      .zrem(this.processingKey, jobId)
      .del(`${this.#prefix}:dedupe:${jobId}`)
      .exec();
  }

  /**
   * Atomically release the active lease and place the job in the delayed ZSET for retry.
   * @param {{
   *   jobId: string,
   *   queue: string,
   *   priority: 'high' | 'normal' | 'low',
   *   workerId: string,
   *   leaseToken: string,
   *   delayMs: number,
   *   dedupeTtlSeconds?: number,
   * }} params
   * @returns {Promise<boolean>}
   */
  async scheduleRetry({ jobId, queue, priority, workerId, leaseToken, delayMs, dedupeTtlSeconds = 86_400 }) {
    const leaseKey = this.leaseKey(jobId);
    const dedupeKey = `${this.#prefix}:dedupe:${jobId}`;
    const leaseValue = `${workerId}:${leaseToken}`;
    const delayedMember = `${queue}:${priority}:${jobId}`;
    const res = await this.#redis.eval(
      SCHEDULE_RETRY_LUA,
      4,
      this.processingKey,
      leaseKey,
      dedupeKey,
      this.delayedKey,
      jobId,
      leaseValue,
      delayedMember,
      String(Math.max(0, Math.trunc(delayMs))),
      String(dedupeTtlSeconds),
    );
    return Number(res) === 1;
  }

  /**
   * Record a job in the Redis Dead-Letter ZSET (scored by dead-lettered timestamp).
   * @param {string} jobId
   * @returns {Promise<void>}
   */
  async pushDlq(jobId) {
    await this.#redis.zadd(this.dlqKey, Date.now(), jobId);
  }

  /**
   * Remove a job from the Redis Dead-Letter ZSET (e.g., upon manual requeue).
   * @param {string} jobId
   * @returns {Promise<void>}
   */
  async removeDlq(jobId) {
    await this.#redis.zrem(this.dlqKey, jobId);
  }

  /**
   * Promote due delayed jobs into ready queues.
   * @param {number} [batchSize=100]
   * @returns {Promise<number>}
   */
  async promoteDelayed(batchSize = 100) {
    const res = await this.#redis.eval(
      PROMOTE_DELAYED_LUA,
      1,
      this.delayedKey,
      `${this.#prefix}:queue:ready:`,
      String(batchSize),
    );
    return Number(res);
  }

  /**
   * Publish worker heartbeat so liveness and concurrency load can be observed.
   * @param {{ workerId: string, activeJobs: number, concurrency: number, ttlSeconds?: number }} params
   * @returns {Promise<void>}
   */
  async heartbeatWorker({ workerId, activeJobs, concurrency, ttlSeconds = 15 }) {
    const payload = JSON.stringify({
      workerId,
      activeJobs,
      concurrency,
      updatedAt: new Date().toISOString(),
    });
    const hbKey = this.workerHbKey(workerId);
    await this.#redis
      .multi()
      .set(hbKey, payload, 'EX', ttlSeconds)
      .zadd(this.activeWorkersKey, Date.now(), workerId)
      .exec();
  }

  /**
   * Remove worker heartbeat on clean shutdown.
   * @param {string} workerId
   * @returns {Promise<void>}
   */
  async unregisterWorker(workerId) {
    await this.#redis.multi().del(this.workerHbKey(workerId)).zrem(this.activeWorkersKey, workerId).exec();
  }

  /**
   * Detect workers whose heartbeat key expired and remove them from the active set.
   * @returns {Promise<string[]>} List of dead worker IDs pruned.
   */
  async pruneDeadWorkers() {
    const workers = await this.#redis.zrange(this.activeWorkersKey, 0, -1);
    if (workers.length === 0) return [];

    /** @type {string[]} */
    const dead = [];
    for (const workerId of workers) {
      const alive = await this.#redis.exists(this.workerHbKey(workerId));
      if (alive === 0) {
        await this.#redis.zrem(this.activeWorkersKey, workerId);
        dead.push(workerId);
      }
    }
    return dead;
  }
}
