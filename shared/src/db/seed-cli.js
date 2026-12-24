import pg from 'pg';
import { baseEnvSchema, ConfigError, loadConfig } from '../config.js';
import { ensureDefaultTenant, mintDevApiKey, revokeDevApiKey } from './dev-keys.js';

const seedEnvSchema = baseEnvSchema.pick({ NODE_ENV: true, DATABASE_URL: true });

/**
 * Usage:
 *   npm run seed                        Ensure `default` tenant & mint initial key if none active
 *   npm run seed:key                    Mint a NEW API key for `default` tenant (prints raw key once)
 *   npm run seed:revoke -- <prefix>     Revoke an existing key by prefix (preserves DB row + audit log)
 */
async function main() {
  const args = process.argv.slice(2);
  const isNew = args.includes('--new');
  const revokeIdx = args.indexOf('--revoke');
  const revokePrefix = revokeIdx !== -1 ? args[revokeIdx + 1] : undefined;
  const nameIdx = args.indexOf('--name');
  const keyName = nameIdx !== -1 && args[nameIdx + 1] ? args[nameIdx + 1] : 'Local Dev Key';

  if (revokeIdx !== -1 && (!revokePrefix || revokePrefix.startsWith('--'))) {
    process.stderr.write('Usage: npm run seed:revoke -- <key_prefix>\n');
    process.exit(2);
  }

  const config = loadConfig(seedEnvSchema);
  const client = new pg.Client({ connectionString: config.DATABASE_URL, application_name: 'flowforge-seed' });
  await client.connect();

  try {
    const tenant = await ensureDefaultTenant(client);

    if (revokePrefix) {
      const { revoked, record } = await revokeDevApiKey(client, { tenantId: tenant.id, keyPrefix: revokePrefix });
      if (!revoked) {
        process.stderr.write(`No active API key found with prefix "${revokePrefix}" for tenant "${tenant.slug}".\n`);
        process.exit(1);
      }
      process.stdout.write(`Revoked API key "${record.key_prefix}" (${record.name}) at ${record.revoked_at.toISOString()}\n`);
      return;
    }

    if (!isNew) {
      const { rows: existingKeys } = await client.query(
        'SELECT key_prefix FROM api_keys WHERE tenant_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1',
        [tenant.id],
      );
      if (existingKeys.length > 0) {
        process.stdout.write(
          `Tenant "${tenant.slug}" (${tenant.id}) already has active API key prefix "${existingKeys[0].key_prefix}".\n` +
            `Existing raw keys cannot be recovered because only their SHA-256 hash is stored.\n` +
            `To generate a new key:    npm run seed:key\n` +
            `To revoke an old prefix:  npm run seed:revoke -- ${existingKeys[0].key_prefix}\n`,
        );
        return;
      }
    }

    const minted = await mintDevApiKey(client, { tenantId: tenant.id, name: keyName });
    process.stdout.write(`Tenant: "${tenant.slug}" (${tenant.id})\n`);
    process.stdout.write(`Key prefix: ${minted.keyPrefix}\n`);
    process.stdout.write(`Scopes: ${minted.scopes.join(', ')}\n`);
    process.stdout.write(`Raw API key (save this, shown once): ${minted.rawKey}\n`);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof ConfigError ? err.message : String(err?.stack ?? err)}\n`);
  process.exit(1);
});
