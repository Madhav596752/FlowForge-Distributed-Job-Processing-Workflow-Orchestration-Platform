import { createHash, timingSafeEqual } from 'node:crypto';
import { ForbiddenError, UnauthorizedError } from '../errors.js';
import { enforceTenantRateLimit } from './rate-limit.js';

const API_KEY_PATTERN = /^ff_([a-z0-9]{8,16})_([A-Za-z0-9_-]{16,128})$/;

/**
 * Extract the raw API key from `X-API-Key` or `Authorization: Bearer <key>`.
 * @param {import('express').Request} req
 * @returns {string | null}
 */
function extractRawKey(req) {
  const headerKey = req.headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim().length > 0) {
    return headerKey.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    return token.length > 0 ? token : null;
  }
  return null;
}

/**
 * Hash a raw API key with SHA-256 (32 bytes, matching `api_keys.key_hash`).
 * @param {string} rawKey
 * @returns {Buffer}
 */
export function hashApiKey(rawKey) {
  return createHash('sha256').update(rawKey, 'utf8').digest();
}

/**
 * Authenticate requests using `api_keys` (indexed by `key_prefix`) and verify scope.
 * Optionally enforces per-tenant token-bucket rate limiting when `rateLimiter` is provided.
 * @param {import('@flowforge/shared').DbPool} db
 * @param {string} requiredScope
 * @param {import('@flowforge/shared').TokenBucketRateLimiter} [rateLimiter]
 * @returns {import('express').RequestHandler}
 */
export function requireApiKey(db, requiredScope, rateLimiter) {
  return async (req, res, next) => {
    const rawKey = extractRawKey(req);
    if (!rawKey) return next(new UnauthorizedError());

    const match = API_KEY_PATTERN.exec(rawKey);
    if (!match) return next(new UnauthorizedError());
    const prefix = match[1];

    const { rows } = await db.query(
      `SELECT k.id, k.tenant_id, k.key_hash, k.scopes, k.expires_at, k.revoked_at,
              t.status AS tenant_status, t.rate_limit_capacity, t.rate_limit_refill_per_sec
       FROM api_keys k
       JOIN tenants t ON t.id = k.tenant_id
       WHERE k.key_prefix = $1`,
      [prefix],
    );

    const record = rows[0];
    if (!record) return next(new UnauthorizedError());

    const candidateHash = hashApiKey(rawKey);
    const storedHash = Buffer.isBuffer(record.key_hash) ? record.key_hash : Buffer.from(record.key_hash);
    if (candidateHash.length !== storedHash.length || !timingSafeEqual(candidateHash, storedHash)) {
      return next(new UnauthorizedError());
    }

    if (record.revoked_at !== null) return next(new UnauthorizedError('API key has been revoked'));
    if (record.expires_at !== null && new Date(record.expires_at) <= new Date()) {
      return next(new UnauthorizedError('API key has expired'));
    }
    if (record.tenant_status !== 'active') {
      return next(new ForbiddenError('Tenant is suspended'));
    }
    if (!Array.isArray(record.scopes) || !record.scopes.includes(requiredScope)) {
      return next(new ForbiddenError(`Missing required scope: ${requiredScope}`));
    }

    req.auth = {
      tenantId: record.tenant_id,
      apiKeyId: record.id,
      scopes: record.scopes,
    };

    if (rateLimiter) {
      try {
        const override = {
          ...(record.rate_limit_capacity ? { capacity: Number(record.rate_limit_capacity) } : {}),
          ...(record.rate_limit_refill_per_sec ? { refillRatePerSec: Number(record.rate_limit_refill_per_sec) } : {}),
        };
        await enforceTenantRateLimit(rateLimiter, req, res, record.tenant_id, override);
      } catch (err) {
        return next(err);
      }
    }

    // Best-effort last_used_at update; never fail the request if this minor write blips.
    void db.query('UPDATE api_keys SET last_used_at = now() WHERE id = $1', [record.id]).catch((err) => {
      req.log?.warn({ err, apiKeyId: record.id }, 'failed to update api_key last_used_at');
    });

    return next();
  };
}
