import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { baseEnvSchema, ConfigError, loadConfig } from '../config.js';

const seedEnvSchema = baseEnvSchema.pick({ NODE_ENV: true, DATABASE_URL: true });

/**
 * Idempotently seeds a `default` tenant and (if none exists) a dev API key.
 * Usage: `npm run seed`
 */
async function main() {
  const config = loadConfig(seedEnvSchema);
  const client = new pg.Client({ connectionString: config.DATABASE_URL, application_name: 'flowforge-seed' });
  await client.connect();

  try {
    const { rows: tenantRows } = await client.query(
      `INSERT INTO tenants (slug, name)
       VALUES ('default', 'Default Tenant')
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
       RETURNING id, slug`,
    );
    const tenant = tenantRows[0];

    const { rows: existingKeys } = await client.query(
      'SELECT key_prefix FROM api_keys WHERE tenant_id = $1 AND revoked_at IS NULL LIMIT 1',
      [tenant.id],
    );

    if (existingKeys.length > 0) {
      process.stdout.write(
        `Tenant "${tenant.slug}" (${tenant.id}) already has active API key prefix "${existingKeys[0].key_prefix}".\n`,
      );
      return;
    }

    const prefix = randomBytes(6).toString('hex'); // 12 lowercase hex chars
    const secret = randomBytes(24).toString('base64url');
    const rawKey = `ff_${prefix}_${secret}`;
    const keyHash = createHash('sha256').update(rawKey, 'utf8').digest();

    await client.query(
      `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, scopes)
       VALUES ($1, 'Local Dev Key', $2, $3, ARRAY['jobs:read', 'jobs:write', 'keys:manage'])`,
      [tenant.id, prefix, keyHash],
    );

    process.stdout.write(`Seeded tenant "${tenant.slug}" (${tenant.id})\n`);
    process.stdout.write(`Dev API key (save this, shown once): ${rawKey}\n`);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof ConfigError ? err.message : String(err?.stack ?? err)}\n`);
  process.exit(1);
});
