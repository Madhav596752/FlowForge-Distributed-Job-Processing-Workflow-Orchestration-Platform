/**
 * Distributed Token-Bucket Rate Limiter backed by Redis + atomic Lua + Redis TIME.
 *
 * Analogy: a bucket that holds up to `capacity` tokens and drips `refillRatePerSec` new
 * tokens every second. Each API request costs 1 token. Bursts up to `capacity` are allowed,
 * and sustained traffic is capped at `refillRatePerSec`.
 */

const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refillPerMs = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local ttlMs = tonumber(ARGV[4])

local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local data = redis.call('HMGET', key, 'tokens', 'last_ms')
local tokens = tonumber(data[1])
local lastMs = tonumber(data[2])

if tokens == nil or lastMs == nil then
  tokens = capacity
  lastMs = nowMs
else
  local elapsed = math.max(0, nowMs - lastMs)
  tokens = math.min(capacity, tokens + elapsed * refillPerMs)
  lastMs = nowMs
end

if tokens >= cost then
  tokens = tokens - cost
  redis.call('HSET', key, 'tokens', tostring(tokens), 'last_ms', tostring(lastMs))
  redis.call('PEXPIRE', key, ttlMs)
  return {1, math.floor(tokens), 0}
end

local deficit = cost - tokens
local retryAfterMs = math.ceil(deficit / refillPerMs)
redis.call('HSET', key, 'tokens', tostring(tokens), 'last_ms', tostring(lastMs))
redis.call('PEXPIRE', key, ttlMs)
return {0, 0, retryAfterMs}
`;

export class TokenBucketRateLimiter {
  /** @type {import('ioredis').Redis} */
  #redis;
  /** @type {number} */
  #capacity;
  /** @type {number} */
  #refillRatePerSec;
  /** @type {string} */
  #keyPrefix;

  /**
   * @param {import('ioredis').Redis} redis
   * @param {{ capacity?: number, refillRatePerSec?: number, keyPrefix?: string }} [options]
   */
  constructor(redis, options = {}) {
    this.#redis = redis;
    this.#capacity = options.capacity ?? 60;
    this.#refillRatePerSec = options.refillRatePerSec ?? 20;
    this.#keyPrefix = options.keyPrefix ?? 'ff:ratelimit';
  }

  /** @returns {number} */
  get capacity() {
    return this.#capacity;
  }

  /**
   * Consume `cost` tokens for `bucketId` (e.g. `tenantId`).
   * Optional `override` lets per-tenant limits override global defaults.
   * @param {string} bucketId
   * @param {number} [cost=1]
   * @param {{ capacity?: number, refillRatePerSec?: number }} [override]
   * @returns {Promise<{ allowed: boolean, remaining: number, retryAfterMs: number, limit: number }>}
   */
  async consume(bucketId, cost = 1, override = {}) {
    const capacity = override.capacity ?? this.#capacity;
    const refillRatePerSec = override.refillRatePerSec ?? this.#refillRatePerSec;
    const key = `${this.#keyPrefix}:${bucketId}`;
    const refillPerMs = refillRatePerSec / 1000;
    const ttlMs = Math.max(10_000, Math.ceil((capacity / refillRatePerSec) * 1000) * 2);

    const result = await this.#redis.eval(
      TOKEN_BUCKET_LUA,
      1,
      key,
      String(capacity),
      String(refillPerMs),
      String(cost),
      String(ttlMs),
    );

    const [allowedInt, remaining, retryAfterMs] = /** @type {[number, number, number]} */ (result);
    return {
      allowed: Number(allowedInt) === 1,
      remaining: Number(remaining),
      retryAfterMs: Number(retryAfterMs),
      limit: capacity,
    };
  }
}
