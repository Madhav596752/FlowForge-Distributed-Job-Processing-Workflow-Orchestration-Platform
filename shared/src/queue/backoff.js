/**
 * Exponential backoff with Full Jitter (AWS Architecture Blog pattern).
 *
 * Why Full Jitter?
 * If 1,000 jobs fail at the same moment because a downstream API blipped, deterministic
 * exponential backoff causes all 1,000 to retry at the exact same millisecond ("thundering herd").
 * Full jitter spreads retries uniformly across [0, min(maxDelayMs, baseDelayMs * 2^(attempt - 1))].
 */

/**
 * Compute retry delay in milliseconds using exponential backoff + full jitter.
 * @param {number} attempt 1-based attempt number that just failed (1, 2, 3, ...).
 * @param {{
 *   baseDelayMs?: number,
 *   maxDelayMs?: number,
 *   jitter?: boolean,
 *   random?: () => number,
 * }} [options]
 * @returns {{ delayMs: number, capMs: number }}
 */
export function calculateBackoffDelay(attempt, options = {}) {
  const baseDelayMs = options.baseDelayMs ?? 1_000;
  const maxDelayMs = options.maxDelayMs ?? 60_000;
  const jitter = options.jitter ?? true;
  const random = options.random ?? Math.random;

  const safeAttempt = Math.max(1, Math.trunc(attempt));
  const exponent = Math.min(30, safeAttempt - 1);
  const capMs = Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);

  if (!jitter) {
    return { delayMs: Math.round(capMs), capMs };
  }

  const delayMs = Math.floor(random() * (capMs + 1));
  return { delayMs, capMs };
}
