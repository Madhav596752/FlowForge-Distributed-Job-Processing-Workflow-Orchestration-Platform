/** @typedef {import('./db/pool.js').DbPool} DbPool */
/** @typedef {import('ioredis').Redis} Redis */
/** @typedef {'up' | 'down'} DependencyStatus */
/** @typedef {() => Promise<void>} DependencyCheck */

/**
 * @typedef {Object} ReadinessReport
 * @property {boolean} ready
 * @property {Record<string, { status: DependencyStatus, latencyMs: number, error?: string }>} checks
 */

/**
 * @param {DependencyCheck} check
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
async function withTimeout(check, timeoutMs) {
  let timer;
  try {
    await Promise.race([
      check(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run all dependency checks in parallel, each with its own timeout.
 * A hung dependency must make /ready answer "not ready" quickly, not hang the probe.
 * @param {Record<string, DependencyCheck>} checks
 * @param {number} [timeoutMs=2000]
 * @returns {Promise<ReadinessReport>}
 */
export async function checkReadiness(checks, timeoutMs = 2_000) {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]) => {
      const startedAt = performance.now();
      try {
        await withTimeout(check, timeoutMs);
        return [name, { status: 'up', latencyMs: Math.round(performance.now() - startedAt) }];
      } catch (err) {
        return [
          name,
          {
            status: 'down',
            latencyMs: Math.round(performance.now() - startedAt),
            error: err instanceof Error ? err.message : String(err),
          },
        ];
      }
    }),
  );
  const result = Object.fromEntries(entries);
  return { ready: Object.values(result).every((c) => c.status === 'up'), checks: result };
}

/**
 * @param {DbPool} db
 * @returns {DependencyCheck}
 */
export function postgresCheck(db) {
  return async () => {
    await db.query('SELECT 1');
  };
}

/**
 * @param {Redis} redis
 * @returns {DependencyCheck}
 */
export function redisCheck(redis) {
  return async () => {
    const reply = await redis.ping();
    if (reply !== 'PONG') throw new Error(`unexpected PING reply: ${reply}`);
  };
}
