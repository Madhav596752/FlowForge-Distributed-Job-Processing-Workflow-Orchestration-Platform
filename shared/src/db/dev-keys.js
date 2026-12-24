import { createHash, randomBytes } from 'node:crypto';

export const DEFAULT_DEV_SCOPES = ['jobs:read', 'jobs:write', 'keys:manage'];

/**
 * Ensure the `default` tenant exists and return `{ id, slug }`.
 * @param {import('pg').Client | import('pg').PoolClient} client
 * @returns {Promise<{ id: string, slug: string }>}
 */
export async function ensureDefaultTenant(client) {
  const { rows } = await client.query(
    `INSERT INTO tenants (slug, name)
     VALUES ('default', 'Default Tenant')
     ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
     RETURNING id, slug`,
  );
  return rows[0];
}

/**
 * Generate a cryptographically random `ff_<prefix>_<secret>` API key,
 * store ONLY its SHA-256 hash in `api_keys`, and record an `API_KEY_CREATED` audit log.
 * The raw key is returned once and never persisted.
 * @param {import('pg').Client | import('pg').PoolClient} client
 * @param {{ tenantId: string, name?: string, scopes?: string[] }} params
 * @returns {Promise<{ id: string, keyPrefix: string, rawKey: string, scopes: string[] }>}
 */
export async function mintDevApiKey(client, { tenantId, name = 'Local Dev Key', scopes = DEFAULT_DEV_SCOPES }) {
  const prefix = randomBytes(6).toString('hex'); // 12 lowercase hex chars
  const secret = randomBytes(24).toString('base64url');
  const rawKey = `ff_${prefix}_${secret}`;
  const keyHash = createHash('sha256').update(rawKey, 'utf8').digest();

  await client.query('BEGIN');
  try {
    const { rows } = await client.query(
      `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, scopes)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, key_prefix, scopes`,
      [tenantId, name, prefix, keyHash, scopes],
    );
    const created = rows[0];

    await client.query(
      `INSERT INTO audit_logs (tenant_id, action, target_id, metadata)
       VALUES ($1, 'API_KEY_CREATED', $2, $3::jsonb)`,
      [tenantId, created.id, JSON.stringify({ name, key_prefix: created.key_prefix, scopes: created.scopes, source: 'seed-cli' })],
    );

    await client.query('COMMIT');
    return { id: created.id, keyPrefix: created.key_prefix, rawKey, scopes: created.scopes };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

/**
 * Revoke an active API key by `key_prefix` for a tenant, preserving the record
 * and writing an `API_KEY_REVOKED` audit log entry.
 * @param {import('pg').Client | import('pg').PoolClient} client
 * @param {{ tenantId: string, keyPrefix: string }} params
 * @returns {Promise<{ revoked: boolean, record: { id: string, name: string, key_prefix: string, revoked_at: Date } | null }>}
 */
export async function revokeDevApiKey(client, { tenantId, keyPrefix }) {
  await client.query('BEGIN');
  try {
    const { rows } = await client.query(
      `UPDATE api_keys
       SET revoked_at = now()
       WHERE tenant_id = $1 AND key_prefix = $2 AND revoked_at IS NULL
       RETURNING id, name, key_prefix, revoked_at`,
      [tenantId, keyPrefix],
    );

    if (rows.length === 0) {
      await client.query('COMMIT');
      return { revoked: false, record: null };
    }

    const record = rows[0];
    await client.query(
      `INSERT INTO audit_logs (tenant_id, action, target_id, metadata)
       VALUES ($1, 'API_KEY_REVOKED', $2, $3::jsonb)`,
      [tenantId, record.id, JSON.stringify({ name: record.name, key_prefix: record.key_prefix, source: 'seed-cli' })],
    );

    await client.query('COMMIT');
    return { revoked: true, record };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}
