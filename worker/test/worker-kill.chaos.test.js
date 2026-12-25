import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  baseEnvSchema,
  createDbPool,
  createLogger,
  createRedis,
  loadConfig,
  Migrator,
  withTransaction,
} from '@flowforge/shared';
import { createTestDatabase, repoMigrationsDir } from '../../shared/test/helpers/test-db.js';

const envSchema = baseEnvSchema.pick({
  NODE_ENV: true,
  DATABASE_URL: true,
  REDIS_URL: true,
  PG_POOL_MAX: true,
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {string} scriptPath
 * @param {Record<string, string>} extraEnv
 */
function spawnService(scriptPath, extraEnv) {
  return spawn(process.execPath, [scriptPath], {
    env: { ...process.env, LOG_LEVEL: 'error', LOG_PRETTY: 'false', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('chaos: worker SIGKILL crash recovery', () => {
  /** @type {import('../../shared/test/helpers/test-db.js').TestDatabase} */
  let testDb;
  /** @type {import('pg').Pool} */
  let db;
  /** @type {import('ioredis').Redis} */
  let redis;
  const logger = createLogger({ service: 'chaos-test', level: 'silent' });

  beforeAll(async () => {
    const config = loadConfig(envSchema);
    testDb = await createTestDatabase();
    await new Migrator({
      connectionString: testDb.url,
      migrationsDir: repoMigrationsDir,
      logger,
    }).up();
    db = createDbPool({
      connectionString: testDb.url,
      max: config.PG_POOL_MAX,
      applicationName: 'flowforge-chaos-test',
      logger,
    });
    redis = createRedis({ url: config.REDIS_URL, connectionName: 'flowforge-chaos-test', logger });
    await redis.connect();
  });

  afterAll(async () => {
    try {
      if (redis?.status === 'ready') {
        const keys = await redis.keys('ff:*');
        if (keys.length > 0) await redis.del(...keys);
        await redis.quit();
      } else {
        redis?.disconnect();
      }
    } catch {
      redis?.disconnect();
    }
    await db?.end();
    await testDb?.drop();
  });

  it('recovers and completes 100% of jobs when a worker is SIGKILLed mid-run', async () => {
    const TOTAL_JOBS = 40;
    const existingKeys = await redis.keys('ff:*');
    if (existingKeys.length > 0) await redis.del(...existingKeys);

    const slug = `chaos-test-${randomUUID().slice(0, 8)}`;
    const { rows: tRows } = await db.query(
      'INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id',
      [slug, 'Chaos Test Tenant'],
    );
    const tenantId = tRows[0].id;

    const workerEnv = {
      DATABASE_URL: testDb.url,
      WORKER_CONCURRENCY: '4',
      WORKER_LEASE_TTL_MS: '1200',
      WORKER_HEARTBEAT_INTERVAL_MS: '350',
      WORKER_POLL_INTERVAL_MS: '35',
      WORKER_HANDLER_DURATION_MS: '90',
      WORKER_HANDLER_FAILURE_RATE: '0',
      WORKER_QUEUES: 'default',
      METRICS_PORT: '0',
    };

    /** @type {import('node:child_process').ChildProcess[]} */
    const children = [];

    try {
      const workers = [
        spawnService('worker/src/main.js', workerEnv),
        spawnService('worker/src/main.js', workerEnv),
      ];
      const reaper = spawnService('reaper/src/main.js', {
        DATABASE_URL: testDb.url,
        REAPER_INTERVAL_MS: '250',
        METRICS_PORT: '0',
      });
      children.push(...workers, reaper);

      await sleep(500);

      const types = ['send_email', 'generate_report', 'resize_image'];
      await withTransaction(db, async (client) => {
        for (let i = 0; i < TOTAL_JOBS; i += 1) {
          const type = types[i % types.length];
          const { rows } = await client.query(
            `INSERT INTO jobs (tenant_id, queue, type, payload, max_attempts)
             VALUES ($1, 'default', $2, $3::jsonb, 5)
             RETURNING id`,
            [tenantId, type, JSON.stringify({ index: i, durationMs: 90 })],
          );
          await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [
            rows[0].id,
          ]);
        }
      });

      let killedMidRun = false;
      let completed = 0;
      let deadLetter = 0;
      const deadline = Date.now() + 35_000;

      while (Date.now() < deadline) {
        const { rows } = await db.query(
          `SELECT status, count(*)::int AS c FROM jobs WHERE tenant_id = $1 GROUP BY status`,
          [tenantId],
        );
        const counts = Object.fromEntries(rows.map((r) => [r.status, r.c]));
        completed = counts.COMPLETED ?? 0;
        deadLetter = counts.DEAD_LETTER ?? 0;
        const running = counts.RUNNING ?? 0;

        if (!killedMidRun && (running >= 2 || completed >= 4)) {
          workers[0].kill('SIGKILL');
          killedMidRun = true;
        }

        if (completed + deadLetter >= TOTAL_JOBS) break;
        await sleep(120);
      }

      expect(killedMidRun).toBe(true);
      expect(completed).toBe(TOTAL_JOBS);
      expect(deadLetter).toBe(0);
    } finally {
      for (const child of children) {
        if (!child.killed) child.kill('SIGTERM');
      }
      await sleep(250);
      for (const child of children) {
        if (!child.killed) child.kill('SIGKILL');
      }
      await db.query('DELETE FROM jobs WHERE tenant_id = $1', [tenantId]);
      await db.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
    }
  });
});
