import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkReadiness,
  createDbPool,
  createLogger,
  ensureDefaultTenant,
  Migrator,
  mintDevApiKey,
  revokeDevApiKey,
} from '@flowforge/shared';
import { createApp } from '../../api/src/app.js';
import { createTestDatabase, repoMigrationsDir } from './helpers/test-db.js';

const logger = createLogger({ service: 'dev-keys-test', level: 'silent' });

/** @type {import('./helpers/test-db.js').TestDatabase} */
let testDb;
/** @type {import('@flowforge/shared').DbPool} */
let db;
/** @type {import('express').Express} */
let app;

beforeAll(async () => {
  testDb = await createTestDatabase();
  await new Migrator({ connectionString: testDb.url, migrationsDir: repoMigrationsDir, logger }).up();
  db = createDbPool({ connectionString: testDb.url, max: 6, applicationName: 'ff-dev-keys-test', logger });
  app = createApp({
    logger,
    db,
    checkReadiness: () => checkReadiness({ postgres: () => db.query('SELECT 1').then(() => undefined) }),
    isShuttingDown: () => false,
  });
});

afterAll(async () => {
  await db?.end();
  await testDb?.drop();
});

describe('dev-keys generation, storage, auth & revocation', () => {
  it('generates a new SHA-256-hashed key for default tenant, authenticates, and revokes safely', async () => {
    const tenant = await ensureDefaultTenant(db);
    expect(tenant.slug).toBe('default');

    // Mint new key
    const minted = await mintDevApiKey(db, { tenantId: tenant.id, name: 'Test Dev Key' });
    expect(minted.rawKey).toMatch(/^ff_[a-f0-9]{12}_[A-Za-z0-9_-]+$/);
    expect(minted.scopes).toEqual(['jobs:read', 'jobs:write', 'keys:manage']);

    // Verify ONLY SHA-256 hash is stored in Postgres
    const { rows } = await db.query('SELECT key_prefix, key_hash, revoked_at FROM api_keys WHERE id = $1', [minted.id]);
    const expectedHash = createHash('sha256').update(minted.rawKey, 'utf8').digest();
    expect(rows[0].key_prefix).toBe(minted.keyPrefix);
    expect(Buffer.compare(rows[0].key_hash, expectedHash)).toBe(0);
    expect(rows[0].revoked_at).toBeNull();

    // Missing / invalid keys rejected without leaking raw keys
    const missing = await request(app).post('/jobs').send({ type: 'send_email' });
    expect(missing.status).toBe(401);

    const invalidKey = 'ff_000000000000_notarealkeyatall12345';
    const invalid = await request(app).post('/jobs').set('x-api-key', invalidKey).send({ type: 'send_email' });
    expect(invalid.status).toBe(401);
    expect(JSON.stringify(invalid.body)).not.toContain(invalidKey);

    // Valid key authenticates POST /jobs (jobs:write) and GET /jobs (jobs:read)
    const created = await request(app)
      .post('/jobs')
      .set('x-api-key', minted.rawKey)
      .set('Idempotency-Key', 'dev-key-test-1')
      .send({ type: 'send_email' });
    expect(created.status).toBe(202);

    const listed = await request(app).get('/jobs').set('authorization', `Bearer ${minted.rawKey}`);
    expect(listed.status).toBe(200);
    expect(listed.body.jobs.some((j) => j.id === created.body.job.id)).toBe(true);

    // Scope validation: read-only key is rejected on POST /jobs (403)
    const readOnly = await mintDevApiKey(db, {
      tenantId: tenant.id,
      name: 'Read Only Key',
      scopes: ['jobs:read'],
    });
    const forbidden = await request(app).post('/jobs').set('x-api-key', readOnly.rawKey).send({ type: 'send_email' });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');

    // Revoke minted key -> preserved in DB, audit_logs recorded, immediately rejected on auth
    const rev = await revokeDevApiKey(db, { tenantId: tenant.id, keyPrefix: minted.keyPrefix });
    expect(rev.revoked).toBe(true);

    const afterRevoke = await request(app).get('/jobs').set('x-api-key', minted.rawKey);
    expect(afterRevoke.status).toBe(401);
    expect(JSON.stringify(afterRevoke.body)).not.toContain(minted.rawKey);

    const dbAfter = await db.query('SELECT revoked_at FROM api_keys WHERE id = $1', [minted.id]);
    expect(dbAfter.rows[0].revoked_at).not.toBeNull();

    const audits = await db.query(
      `SELECT action FROM audit_logs WHERE tenant_id = $1 AND target_id = $2 ORDER BY id ASC`,
      [tenant.id, minted.id],
    );
    expect(audits.rows.map((r) => r.action)).toEqual(['API_KEY_CREATED', 'API_KEY_REVOKED']);
  });
});
