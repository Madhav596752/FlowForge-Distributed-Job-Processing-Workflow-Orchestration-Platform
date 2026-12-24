import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { baseEnvSchema, createDbPool, createLogger, createRedis, loadConfig, withTransaction } from '@flowforge/shared';

const envSchema = baseEnvSchema.pick({
  NODE_ENV: true,
  DATABASE_URL: true,
  REDIS_URL: true,
  PG_POOL_MAX: true,
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Spawn a FlowForge Node service as a real OS child process.
 * @param {string} scriptPath
 * @param {Record<string, string>} extraEnv
 */
function spawnService(scriptPath, extraEnv) {
  return spawn(process.execPath, [scriptPath], {
    env: { ...process.env, LOG_LEVEL: 'warn', LOG_PRETTY: 'false', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function main() {
  const TOTAL_JOBS = 100;
  const config = loadConfig(envSchema);
  const logger = createLogger({ service: 'chaos-lab', level: 'info', pretty: true });
  const db = createDbPool({
    connectionString: config.DATABASE_URL,
    max: config.PG_POOL_MAX,
    applicationName: 'flowforge-chaos-lab',
    logger,
  });
  const redis = createRedis({ url: config.REDIS_URL, connectionName: 'flowforge-chaos-lab', logger });
  await redis.connect();

  // Ensure clean Redis state for the chaos run
  const existingKeys = await redis.keys('ff:*');
  if (existingKeys.length > 0) await redis.del(...existingKeys);

  const slug = `chaos-${randomUUID().slice(0, 8)}`;
  const { rows: tRows } = await db.query('INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id', [
    slug,
    'Chaos Test Tenant',
  ]);
  const tenantId = tRows[0].id;

  const workerEnv = {
    WORKER_CONCURRENCY: '5',
    WORKER_LEASE_TTL_MS: '1500',
    WORKER_HEARTBEAT_INTERVAL_MS: '400',
    WORKER_POLL_INTERVAL_MS: '40',
    WORKER_HANDLER_DURATION_MS: '80',
    WORKER_HANDLER_FAILURE_RATE: '0',
    WORKER_QUEUES: 'default',
    METRICS_PORT: '0',
  };

  /** @type {import('node:child_process').ChildProcess[]} */
  const children = [];

  try {
    // 1. Start 3 real worker processes + 1 reaper process
    const workers = [
      spawnService('worker/src/main.js', workerEnv),
      spawnService('worker/src/main.js', workerEnv),
      spawnService('worker/src/main.js', workerEnv),
    ];
    const reaper = spawnService('reaper/src/main.js', { REAPER_INTERVAL_MS: '300', METRICS_PORT: '0' });
    children.push(...workers, reaper);

    // Give processes a brief moment to connect to Postgres & Redis
    await sleep(600);

    // 2. Submit 100 jobs in a single transaction (just like API + outbox)
    const types = ['send_email', 'generate_report', 'resize_image'];
    await withTransaction(db, async (client) => {
      for (let i = 0; i < TOTAL_JOBS; i += 1) {
        const type = types[i % types.length];
        const { rows } = await client.query(
          `INSERT INTO jobs (tenant_id, queue, type, payload, max_attempts)
           VALUES ($1, 'default', $2, $3::jsonb, 5)
           RETURNING id`,
          [tenantId, type, JSON.stringify({ index: i, durationMs: 80 })],
        );
        await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [rows[0].id]);
      }
    });

    const startedAt = Date.now();
    logger.info({ totalJobs: TOTAL_JOBS, pids: workers.map((w) => w.pid) }, 'submitted 100 jobs to 3 workers');

    // 3. Wait until workers are actively executing mid-run, then SIGKILL (kill -9) Worker 1
    let killed = false;
    const deadline = Date.now() + 45_000;
    let completed = 0;
    let deadLetter = 0;

    while (Date.now() < deadline) {
      const { rows } = await db.query(
        `SELECT status, count(*)::int AS c FROM jobs WHERE tenant_id = $1 GROUP BY status`,
        [tenantId],
      );
      const counts = Object.fromEntries(rows.map((r) => [r.status, r.c]));
      completed = counts.COMPLETED ?? 0;
      deadLetter = counts.DEAD_LETTER ?? 0;
      const running = counts.RUNNING ?? 0;

      if (!killed && (running >= 3 || completed >= 10)) {
        const victim = workers[0];
        logger.warn({ pid: victim.pid, completed, running }, 'sending SIGKILL (kill -9) to worker-1 mid-run!');
        victim.kill('SIGKILL');
        killed = true;
      }

      if (completed + deadLetter >= TOTAL_JOBS) break;
      await sleep(150);
    }

    const { rows: attemptRows } = await db.query(
      `SELECT a.status, count(*)::int AS c
       FROM job_attempts a
       JOIN jobs j ON j.id = a.job_id
       WHERE j.tenant_id = $1
       GROUP BY a.status`,
      [tenantId],
    );
    const attemptStats = Object.fromEntries(attemptRows.map((r) => [r.status, r.c]));

    const summary = {
      totalSubmitted: TOTAL_JOBS,
      completed,
      deadLetter,
      killedWorkerPid: workers[0].pid,
      killedMidRun: killed,
      attemptStats,
      durationMs: Date.now() - startedAt,
    };

    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);

    if (!killed) throw new Error('Chaos assertion failed: worker-1 was never killed mid-run');
    if (completed !== TOTAL_JOBS || deadLetter !== 0) {
      throw new Error(`Chaos assertion failed: expected ${TOTAL_JOBS} COMPLETED and 0 DEAD_LETTER, got ${completed} COMPLETED and ${deadLetter} DEAD_LETTER`);
    }
  } finally {
    for (const child of children) {
      if (!child.killed) child.kill('SIGTERM');
    }
    await sleep(300);
    for (const child of children) {
      if (!child.killed) child.kill('SIGKILL');
    }
    await db.query('DELETE FROM jobs WHERE tenant_id = $1', [tenantId]);
    await db.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
    await redis.quit();
    await db.end();
  }
}

main().catch((err) => {
  process.stderr.write(`${String(err?.stack ?? err)}\n`);
  process.exit(1);
});
