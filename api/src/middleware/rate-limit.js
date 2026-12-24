import { TooManyRequestsError } from '../errors.js';

/**
 * Enforce per-tenant token-bucket rate limiting using Redis.
 * @param {import('@flowforge/shared').TokenBucketRateLimiter} rateLimiter
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {string} tenantId
 * @param {{ capacity?: number, refillRatePerSec?: number }} [override]
 */
export async function enforceTenantRateLimit(rateLimiter, req, res, tenantId, override = {}) {
  const result = await rateLimiter.consume(tenantId, 1, override);
  res.setHeader('X-RateLimit-Limit', String(result.limit));
  res.setHeader('X-RateLimit-Remaining', String(result.remaining));

  if (!result.allowed) {
    const retryAfterSec = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
    res.setHeader('Retry-After', String(retryAfterSec));
    req.log?.warn({ tenant_id: tenantId, retry_after_sec: retryAfterSec }, 'tenant rate limit exceeded');
    throw new TooManyRequestsError(retryAfterSec);
  }
}
