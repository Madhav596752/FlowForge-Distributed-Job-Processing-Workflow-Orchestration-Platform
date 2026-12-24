import { randomUUID } from 'node:crypto';
import { createDbPool, createLogger, createRedis, loadConfig, baseEnvSchema, withTransaction } from '@flowforge/shared';

const envSchema = baseEnvSchema.pick({
  NODE_ENV: true,
  LOG_LEVEL: true,
  LOG_PRETTY: true,
  DATABASE_URL: true,
  REDIS_URL: true,
  PG_POOL_MAX: true,
});

/**
 * Safe Redis lock release: delete ONLY if the caller still owns the token.
 * Prevents Worker 1 (after a pause) from deleting Worker 2's fresh lock.
 */
const RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Create a fresh tenant + 1 QUEUED job for each experiment.
 * @param {import('@flowforge/shared').DbPool} db
 * @param {string} label
 * @returns {Promise<{ tenantId: string, jobId: string }>}
 */
async function seedOneJob(db, label) {
  const slug = `lab-${label}-${randomUUID().slice(0, 8)}`;
  const { rows: tRows } = await db.query(
    'INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id',
    [slug, `Lab ${label}`],
  );
  const tenantId = tRows[0].id;

  const { rows: jRows } = await db.query(
    `INSERT INTO jobs (tenant_id, queue, type, status, payload)
     VALUES ($1, 'default', 'send_email', 'QUEUED', '{"to":"user@example.com"}'::jsonb)
     RETURNING id`,
    [tenantId],
  );
  return { tenantId, jobId: jRows[0].id };
}

/**
 * Clean up temporary lab tenant/jobs.
 * @param {import('@flowforge/shared').DbPool} db
 * @param {string} tenantId
 */
async function cleanupTenant(db, tenantId) {
  await db.query('DELETE FROM jobs WHERE tenant_id = $1', [tenantId]);
  await db.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
}

/**
 * MODE 1 (BROKEN): 3 workers do SELECT ... WHERE status = 'QUEUED' without locking.
 * All 3 read the same row before any of them updates it -> job runs 3 times!
 * @param {import('@flowforge/shared').DbPool} db
 */
async function runBrokenRace(db) {
  const { tenantId, jobId } = await seedOneJob(db, 'broken');
  let executions = 0;

  try {
    const worker = async (workerId) => {
      // 1. Check (unprotected SELECT)
      const { rows } = await db.query(
        `SELECT id FROM jobs WHERE tenant_id = $1 AND status = 'QUEUED' LIMIT 1`,
        [tenantId],
      );
      if (rows.length === 0) return `${workerId}: saw no job`;

      // Tiny realistic gap (network/event-loop jitter) before acting
      await sleep(20);

      // 2. Act (blindly claim and execute)
      await db.query(
        `UPDATE jobs SET status = 'RUNNING', locked_by = $1, lease_expires_at = now() + interval '30 seconds'
         WHERE id = $2`,
        [workerId, rows[0].id],
      );
      executions += 1;
      await sleep(30);
      await db.query(
        `UPDATE jobs SET status = 'COMPLETED', finished_at = now(), locked_by = NULL, lease_expires_at = NULL
         WHERE id = $1`,
        [rows[0].id],
      );
      return `${workerId}: EXECUTED job ${rows[0].id}`;
    };

    const results = await Promise.all([worker('worker-1'), worker('worker-2'), worker('worker-3')]);
    return { mode: 'broken', jobId, executions, results };
  } finally {
    await cleanupTenant(db, tenantId);
  }
}

/**
 * MODE 2 (REDIS LOCK): SET lockKey token NX PX ttl + Lua compare-and-delete release.
 * @param {import('@flowforge/shared').DbPool} db
 * @param {import('ioredis').Redis} redis
 */
async function runRedisLock(db, redis) {
  const { tenantId, jobId } = await seedOneJob(db, 'redis-lock');
  const lockKey = `ff:lab:lock:${jobId}`;
  let executions = 0;

  try {
    const worker = async (workerId) => {
      const { rows } = await db.query(
        `SELECT id FROM jobs WHERE tenant_id = $1 AND status = 'QUEUED' LIMIT 1`,
        [tenantId],
      );
      if (rows.length === 0) return `${workerId}: saw no job`;

      const token = `${workerId}:${randomUUID()}`;
      const acquired = await redis.set(lockKey, token, 'PX', 5_000, 'NX');
      if (acquired !== 'OK') {
        return `${workerId}: lock busy, skipped`;
      }

      try {
        // Re-check status inside lock in case another worker already completed it
        const claimed = await db.query(
          `UPDATE jobs
           SET status = 'RUNNING', locked_by = $1, lease_expires_at = now() + interval '5 seconds', lease_version = lease_version + 1
           WHERE id = $2 AND status = 'QUEUED'
           RETURNING id`,
          [workerId, jobId],
        );
        if (claimed.rowCount === 0) return `${workerId}: already claimed`;

        executions += 1;
        await sleep(30);
        await db.query(
          `UPDATE jobs SET status = 'COMPLETED', finished_at = now(), locked_by = NULL, lease_expires_at = NULL
           WHERE id = $1`,
          [jobId],
        );
        return `${workerId}: acquired lock & EXECUTED job ${jobId}`;
      } finally {
        await redis.eval(RELEASE_LOCK_LUA, 1, lockKey, token);
      }
    };

    const results = await Promise.all([worker('worker-1'), worker('worker-2'), worker('worker-3')]);
    return { mode: 'redis-lock', jobId, executions, results };
  } finally {
    await redis.del(lockKey);
    await cleanupTenant(db, tenantId);
  }
}

/**
 * MODE 3 (POSTGRES SKIP LOCKED): Atomic row-level lock inside a DB transaction.
 * @param {import('@flowforge/shared').DbPool} db
 */
async function runSkipLocked(db) {
  const { tenantId, jobId } = await seedOneJob(db, 'skip-locked');
  let executions = 0;

  try {
    const worker = async (workerId) => {
      const claimedId = await withTransaction(db, async (client) => {
        const { rows } = await client.query(
          `SELECT id FROM jobs
           WHERE tenant_id = $1 AND status = 'QUEUED'
           ORDER BY created_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED`,
          [tenantId],
        );
        if (rows.length === 0) return null;

        await client.query(
          `UPDATE jobs
           SET status = 'RUNNING', locked_by = $1, lease_expires_at = now() + interval '30 seconds', lease_version = lease_version + 1
           WHERE id = $2`,
          [workerId, rows[0].id],
        );
        return rows[0].id;
      });

      if (!claimedId) return `${workerId}: row locked by peer, skipped`;

      executions += 1;
      await sleep(30);
      await db.query(
        `UPDATE jobs SET status = 'COMPLETED', finished_at = now(), locked_by = NULL, lease_expires_at = NULL
         WHERE id = $1`,
        [claimedId],
      );
      return `${workerId}: SKIP LOCKED claimed & EXECUTED job ${claimedId}`;
    };

    const results = await Promise.all([worker('worker-1'), worker('worker-2'), worker('worker-3')]);
    return { mode: 'skip-locked', jobId, executions, results };
  } finally {
    await cleanupTenant(db, tenantId);
  }
}

/**
 * MODE 4 (LOCK EXPIRY MID-JOB): Shows why a Redis lock alone (without heartbeats + fencing)
 * still allows duplicate execution if a worker stalls longer than TTL.
 * @param {import('ioredis').Redis} redis
 */
async function runLockExpiryDemo(redis) {
  const lockKey = `ff:lab:expiry:${randomUUID()}`;
  let executions = 0;

  const slowWorker1 = async () => {
    const token1 = `worker-1:${randomUUID()}`;
    const ok = await redis.set(lockKey, token1, 'PX', 80, 'NX'); // 80ms TTL
    if (ok !== 'OK') return 'worker-1: failed to lock';

    executions += 1;
    await sleep(200); // Job takes 200ms (> 80ms TTL!)
    const released = await redis.eval(RELEASE_LOCK_LUA, 1, lockKey, token1);
    return `worker-1: finished slow job (200ms); lua release returned ${released} (did NOT delete worker-2 lock)`;
  };

  const worker2AfterExpiry = async () => {
    await sleep(110); // Arrives after 80ms TTL expired
    const token2 = `worker-2:${randomUUID()}`;
    const ok = await redis.set(lockKey, token2, 'PX', 5_000, 'NX');
    if (ok !== 'OK') return 'worker-2: lock still held';

    executions += 1;
    await sleep(40);
    const released = await redis.eval(RELEASE_LOCK_LUA, 1, lockKey, token2);
    return `worker-2: acquired expired lock & ALSO EXECUTED; lua release returned ${released}`;
  };

  try {
    const results = await Promise.all([slowWorker1(), worker2AfterExpiry()]);
    return { mode: 'lock-expiry', executions, results };
  } finally {
    await redis.del(lockKey);
  }
}

async function main() {
  const mode = process.argv[2] ?? 'all';
  const config = loadConfig(envSchema);
  const logger = createLogger({ service: 'race-lab', level: 'silent' });
  const db = createDbPool({
    connectionString: config.DATABASE_URL,
    max: config.PG_POOL_MAX,
    applicationName: 'flowforge-race-lab',
    logger,
  });
  const redis = createRedis({ url: config.REDIS_URL, connectionName: 'flowforge-race-lab', logger });
  await redis.connect();

  try {
    /** @type {unknown[]} */
    const outputs = [];
    if (mode === 'broken' || mode === 'all') outputs.push(await runBrokenRace(db));
    if (mode === 'redis-lock' || mode === 'all') outputs.push(await runRedisLock(db, redis));
    if (mode === 'skip-locked' || mode === 'all') outputs.push(await runSkipLocked(db));
    if (mode === 'lock-expiry' || mode === 'all') outputs.push(await runLockExpiryDemo(redis));

    for (const out of outputs) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    }
  } finally {
    await redis.quit();
    await db.end();
  }
}

main().catch((err) => {
  process.stderr.write(`${String(err?.stack ?? err)}\n`);
  process.exit(1);
});
