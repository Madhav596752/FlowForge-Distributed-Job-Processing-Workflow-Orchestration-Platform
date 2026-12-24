import { randomBytes } from 'node:crypto';
import { withTransaction } from '@flowforge/shared';
import { ConflictError, NotFoundError } from '../errors.js';
import { hashApiKey } from '../middleware/auth.js';

/** @typedef {import('@flowforge/shared').DbPool} DbPool */

/**
 * Create a new API key (storing only SHA-256 hash) and write an audit log entry.
 * @param {DbPool} db
 * @param {{
 *   tenantId: string,
 *   actorApiKeyId: string,
 *   input: import('zod').z.infer<typeof import('./schemas.js').createApiKeyBodySchema>,
 *   ipAddress?: string,
 *   requestId?: string,
 * }} params
 */
export async function createApiKey(db, { tenantId, actorApiKeyId, input, ipAddress, requestId }) {
  const prefix = randomBytes(6).toString('hex'); // 12 lowercase hex chars
  const secret = randomBytes(24).toString('base64url');
  const rawKey = `ff_${prefix}_${secret}`;
  const keyHash = hashApiKey(rawKey);

  return withTransaction(db, async (client) => {
    const { rows } = await client.query(
      `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, scopes, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, tenant_id, name, key_prefix, scopes, expires_at, revoked_at, created_at`,
      [tenantId, input.name, prefix, keyHash, input.scopes, input.expires_at ?? null],
    );
    const apiKey = rows[0];

    await client.query(
      `INSERT INTO audit_logs (tenant_id, actor_api_key_id, action, target_id, metadata, ip_address, request_id)
       VALUES ($1, $2, 'API_KEY_CREATED', $3, $4::jsonb, $5, $6)`,
      [
        tenantId,
        actorApiKeyId,
        apiKey.id,
        JSON.stringify({ name: apiKey.name, key_prefix: apiKey.key_prefix, scopes: apiKey.scopes }),
        ipAddress ?? null,
        requestId ?? null,
      ],
    );

    return { apiKey, rawKey };
  });
}

/**
 * List API keys for a tenant (never returns `key_hash`).
 * @param {DbPool} db
 * @param {string} tenantId
 */
export async function listApiKeys(db, tenantId) {
  const { rows } = await db.query(
    `SELECT id, tenant_id, name, key_prefix, scopes, last_used_at, expires_at, revoked_at, created_at
     FROM api_keys
     WHERE tenant_id = $1
     ORDER BY created_at DESC`,
    [tenantId],
  );
  return rows;
}

/**
 * Revoke an API key scoped by tenant and write an audit log entry.
 * @param {DbPool} db
 * @param {{
 *   tenantId: string,
 *   actorApiKeyId: string,
 *   keyId: string,
 *   ipAddress?: string,
 *   requestId?: string,
 * }} params
 */
export async function revokeApiKey(db, { tenantId, actorApiKeyId, keyId, ipAddress, requestId }) {
  return withTransaction(db, async (client) => {
    const { rows } = await client.query(
      `SELECT id, name, key_prefix, revoked_at FROM api_keys WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
      [keyId, tenantId],
    );
    const existing = rows[0];
    if (!existing) {
      throw new NotFoundError('API_KEY_NOT_FOUND', `API key ${keyId} not found`);
    }
    if (existing.revoked_at !== null) {
      throw new ConflictError('API_KEY_ALREADY_REVOKED', 'API key is already revoked');
    }

    const { rows: updated } = await client.query(
      `UPDATE api_keys
       SET revoked_at = now()
       WHERE id = $1
       RETURNING id, tenant_id, name, key_prefix, scopes, last_used_at, expires_at, revoked_at, created_at`,
      [keyId],
    );
    const revoked = updated[0];

    await client.query(
      `INSERT INTO audit_logs (tenant_id, actor_api_key_id, action, target_id, metadata, ip_address, request_id)
       VALUES ($1, $2, 'API_KEY_REVOKED', $3, $4::jsonb, $5, $6)`,
      [
        tenantId,
        actorApiKeyId,
        keyId,
        JSON.stringify({ name: revoked.name, key_prefix: revoked.key_prefix }),
        ipAddress ?? null,
        requestId ?? null,
      ],
    );

    return revoked;
  });
}

/**
 * List security audit logs for a tenant, newest first.
 * @param {DbPool} db
 * @param {string} tenantId
 */
export async function listAuditLogs(db, tenantId) {
  const { rows } = await db.query(
    `SELECT id, tenant_id, actor_api_key_id, action, target_id, metadata, ip_address, request_id, created_at
     FROM audit_logs
     WHERE tenant_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT 50`,
    [tenantId],
  );
  return rows;
}
