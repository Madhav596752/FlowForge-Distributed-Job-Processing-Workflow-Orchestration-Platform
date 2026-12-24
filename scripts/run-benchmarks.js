import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  baseEnvSchema,
  createDbPool,
  createLogger,
  createRedis,
  loadConfig,
  mintDevApiKey,
} from '@flowforge/shared';

const envSchema = baseEnvSchema.pick({
  NODE_ENV: true,
  DATABASE_URL: true,
  REDIS_URL: true,
  PG_POOL_MAX: true,
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function spawnNode(scriptPath, extraEnv) {
  return spawn(process.execPath, [scriptPath], {
    env: { ...process.env, LOG_LEVEL: 'error', LOG_PRETTY: 'false', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function waitForHealth(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function runK6(scriptName, { baseUrl, apiKey, summaryFile }) {
  const cwd = process.cwd();
  const k6Dir = path.join(cwd, 'k6');
  const args = [
    'run',
    '--rm',
    '--add-host=host.docker.internal:host-gateway',
    '-v',
    `${k6Dir}:/scripts`,
    'grafana/k6',
    'run',
    '--quiet',
    '--summary-trend-stats=avg,min,med,max,p(90),p(95),p(99)',
    `--summary-export=/scripts/${summaryFile}`,
    '-e',
    `BASE_URL=${baseUrl}`,
    '-e',
    `API_KEY=${apiKey}`,
    `/scripts/${scriptName}`,
  ];
  const res = spawnSync('docker', args, { encoding: 'utf8' });
  if (res.status !== 0 && res.status !== 99) {
    throw new Error(`k6 ${scriptName} failed (code ${res.status}): ${res.stderr || res.stdout}`);
  }
  const summaryPath = path.join(k6Dir, summaryFile);
  const raw = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
  fs.unlinkSync(summaryPath);
  return raw;
}

async function waitForDrain(db, tenantId, expectedImmediateCount, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await db.query(
      `SELECT count(*) FILTER (WHERE status = 'COMPLETED')::int AS completed,
              count(*) FILTER (WHERE status IN ('PENDING', 'QUEUED', 'RUNNING'))::int AS active
       FROM jobs
       WHERE tenant_id = $1 AND run_at <= now()`,
      [tenantId],
    );
    if (rows[0].completed >= expectedImmediateCount && rows[0].active === 0) {
      return rows[0].completed;
    }
    await sleep(100);
  }
  const { rows } = await db.query(
    `SELECT status, count(*)::int AS c FROM jobs WHERE tenant_id = $1 GROUP BY status`,
    [tenantId],
  );
  throw new Error(`Drain timeout for tenant ${tenantId}: ${JSON.stringify(rows)}`);
}

async function main() {
  const config = loadConfig(envSchema);
  const logger = createLogger({ service: 'bench', level: 'error' });
  const db = createDbPool({
    connectionString: config.DATABASE_URL,
    max: 10,
    applicationName: 'flowforge-bench',
    logger,
  });
  const redis = createRedis({ url: config.REDIS_URL, connectionName: 'flowforge-bench', logger });
  await redis.connect();

  const slug = `bench-${randomUUID().slice(0, 8)}`;
  const { rows: tRows } = await db.query(
    `INSERT INTO tenants (slug, name, max_queued_jobs) VALUES ($1, $2, 100000) RETURNING id`,
    [slug, 'Benchmark Tenant'],
  );
  const tenantId = tRows[0].id;

  const minted = await mintDevApiKey(db, {
    tenantId,
    name: 'bench-key',
    scopes: ['jobs:read', 'jobs:write', 'schedules:read', 'schedules:write'],
  });
  const rawApiKey = minted.rawKey;

  const apiPort = 3199;
  const apiProc = spawnNode('api/src/main.js', {
    PORT: String(apiPort),
    HOST: '0.0.0.0',
    METRICS_PORT: '0',
    API_RATE_LIMIT_CAPACITY: '10000',
    API_RATE_LIMIT_REFILL_PER_SEC: '5000',
    PG_POOL_MAX: '20',
  });

  const results = [];

  try {
    await waitForHealth(`http://127.0.0.1:${apiPort}/health`);

    for (const workerCount of [1, 3, 6]) {
      const existingKeys = await redis.keys('ff:*');
      if (existingKeys.length > 0) await redis.del(...existingKeys);
      await db.query('DELETE FROM jobs WHERE tenant_id = $1', [tenantId]);
      await db.query('DELETE FROM schedules WHERE tenant_id = $1', [tenantId]);

      const workers = [];
      for (let i = 0; i < workerCount; i += 1) {
        workers.push(
          spawnNode('worker/src/main.js', {
            WORKER_CONCURRENCY: '10',
            WORKER_POLL_INTERVAL_MS: '25',
            WORKER_HANDLER_DURATION_MS: '5',
            WORKER_HANDLER_FAILURE_RATE: '0',
            WORKER_QUEUES: 'default',
            METRICS_PORT: '0',
          }),
        );
      }
      const scheduler = spawnNode('scheduler/src/main.js', {
        SCHEDULER_TICK_MS: '500',
        METRICS_PORT: '0',
      });

      await sleep(700);

      try {
        for (const scenario of ['steady.js', 'spike-5000.js', 'mixed.js']) {
          await db.query('DELETE FROM jobs WHERE tenant_id = $1', [tenantId]);
          await db.query('DELETE FROM schedules WHERE tenant_id = $1', [tenantId]);
          const keys = await redis.keys('ff:*');
          if (keys.length > 0) await redis.del(...keys);

          const startMs = Date.now();
          const summary = runK6(scenario, {
            baseUrl: `http://host.docker.internal:${apiPort}`,
            apiKey: rawApiKey,
            summaryFile: `.tmp-${workerCount}-${scenario}.json`,
          });
          const k6ElapsedMs = Date.now() - startMs;

          const { rows: countRows } = await db.query(
            `SELECT count(*) FILTER (WHERE run_at <= now() + interval '500 milliseconds')::int AS immediate_count,
                    count(*)::int AS total_jobs
             FROM jobs WHERE tenant_id = $1`,
            [tenantId],
          );

          await waitForDrain(db, tenantId, countRows[0].immediate_count);
          const totalDrainMs = Date.now() - startMs;

          const { rows: lagRows } = await db.query(
            `SELECT round(avg(EXTRACT(EPOCH FROM (o.published_at - o.created_at)) * 1000))::int AS avg_outbox_lag_ms,
                    round(max(EXTRACT(EPOCH FROM (o.published_at - o.created_at)) * 1000))::int AS max_outbox_lag_ms
             FROM outbox_events o
             JOIN jobs j ON j.id = o.job_id
             WHERE j.tenant_id = $1 AND o.published_at IS NOT NULL`,
            [tenantId],
          );

          const durM = summary.metrics.http_req_duration;
          const dur = durM.values ?? durM;
          const reqsM = summary.metrics.http_reqs;
          const reqs = reqsM.values ?? reqsM;
          const failedM = summary.metrics.http_req_failed;
          const failed = failedM.values ?? failedM;

          const row = {
            workers: workerCount,
            scenario: scenario.replace('.js', ''),
            httpReqs: reqs.count,
            httpRps: Number(reqs.rate.toFixed(1)),
            httpFailedRate: Number((failed.rate ?? failed.value ?? 0).toFixed(4)),
            p50Ms: Number(dur.med.toFixed(2)),
            p95Ms: Number(dur['p(95)'].toFixed(2)),
            p99Ms: Number(dur['p(99)'].toFixed(2)),
            k6ElapsedMs,
            totalJobs: countRows[0].total_jobs,
            totalDrainMs,
            e2eThroughputJobsPerSec: Number(((countRows[0].total_jobs / totalDrainMs) * 1000).toFixed(1)),
            avgOutboxLagMs: lagRows[0]?.avg_outbox_lag_ms ?? 0,
            maxOutboxLagMs: lagRows[0]?.max_outbox_lag_ms ?? 0,
          };
          results.push(row);
          process.stderr.write(`${JSON.stringify(row)}\n`);
        }
      } finally {
        for (const child of [...workers, scheduler]) {
          if (!child.killed) child.kill('SIGTERM');
        }
        await sleep(350);
        for (const child of [...workers, scheduler]) {
          if (!child.killed) child.kill('SIGKILL');
        }
      }
    }
  } finally {
    if (!apiProc.killed) apiProc.kill('SIGTERM');
    await sleep(250);
    if (!apiProc.killed) apiProc.kill('SIGKILL');
    await db.query('DELETE FROM jobs WHERE tenant_id = $1', [tenantId]);
    await db.query('DELETE FROM schedules WHERE tenant_id = $1', [tenantId]);
    await db.query('DELETE FROM audit_logs WHERE tenant_id = $1', [tenantId]);
    await db.query('DELETE FROM api_keys WHERE tenant_id = $1', [tenantId]);
    await db.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
    await redis.quit();
    await db.end();
  }

  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
}

main().catch((err) => {
  process.stderr.write(`${String(err?.stack ?? err)}\n`);
  process.exit(1);
});
