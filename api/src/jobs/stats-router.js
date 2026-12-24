import { Router } from 'express';
import { requireApiKey } from '../middleware/auth.js';

/**
 * Query tenant-scoped KPIs, 60-minute timeseries, status breakdown, and recent activity.
 * @param {import('@flowforge/shared').DbPool} db
 * @param {{
 *   tenantId: string,
 *   redis?: import('ioredis').Redis | null,
 *   queue?: import('@flowforge/shared').RedisQueue | null,
 * }} params
 */
export async function getOverviewStats(db, { tenantId, redis = null, queue = null }) {
  const [kpiRes, seriesRes, breakdownRes, activityRes] = await Promise.all([
    db.query(
      `SELECT
         count(*) FILTER (WHERE status IN ('PENDING', 'QUEUED', 'RUNNING', 'RETRY_WAIT'))::int AS queue_depth,
         count(*) FILTER (WHERE status IN ('COMPLETED', 'DEAD_LETTER') AND finished_at >= now() - interval '1 minute')::int AS throughput_per_min,
         count(*) FILTER (WHERE status = 'COMPLETED')::int AS total_completed,
         count(*) FILTER (WHERE status = 'DEAD_LETTER')::int AS total_dead
       FROM jobs
       WHERE tenant_id = $1`,
      [tenantId],
    ),
    db.query(
      `WITH buckets AS (
         SELECT generate_series(
           date_trunc('minute', now() - interval '59 minutes'),
           date_trunc('minute', now()),
           interval '1 minute'
         ) AS minute
       )
       SELECT
         b.minute,
         to_char(b.minute AT TIME ZONE 'UTC', 'HH24:MI') AS label,
         count(j.id) FILTER (WHERE date_trunc('minute', j.created_at) = b.minute)::int AS enqueued,
         count(j.id) FILTER (WHERE j.status = 'COMPLETED' AND date_trunc('minute', j.finished_at) = b.minute)::int AS completed,
         count(j.id) FILTER (WHERE j.status = 'DEAD_LETTER' AND date_trunc('minute', j.finished_at) = b.minute)::int AS failed
       FROM buckets b
       LEFT JOIN jobs j
         ON j.tenant_id = $1
        AND (j.created_at >= now() - interval '60 minutes' OR j.finished_at >= now() - interval '60 minutes')
       GROUP BY b.minute
       ORDER BY b.minute ASC`,
      [tenantId],
    ),
    db.query(
      `SELECT status, count(*)::int AS count
       FROM jobs
       WHERE tenant_id = $1
       GROUP BY status`,
      [tenantId],
    ),
    db.query(
      `SELECT id, type, queue, priority, status, attempts, max_attempts, last_error, updated_at
       FROM jobs
       WHERE tenant_id = $1
       ORDER BY updated_at DESC, id DESC
       LIMIT 15`,
      [tenantId],
    ),
  ]);

  const k = kpiRes.rows[0];
  const finishedTotal = Number(k.total_completed) + Number(k.total_dead);
  const successRate = finishedTotal === 0 ? 100 : Math.round((Number(k.total_completed) / finishedTotal) * 1000) / 10;

  let activeWorkers = 0;
  if (redis) {
    const key = queue ? queue.activeWorkersKey : 'ff:workers:active';
    activeWorkers = await redis.zcard(key);
  }

  return {
    kpis: {
      queueDepth: k.queue_depth,
      throughputPerMin: k.throughput_per_min,
      successRate,
      activeWorkers,
      totalCompleted: k.total_completed,
      totalDead: k.total_dead,
    },
    timeseries: seriesRes.rows,
    statusBreakdown: breakdownRes.rows,
    recentActivity: activityRes.rows,
  };
}

/**
 * Create `/stats` router (`GET /stats/overview`).
 * @param {{
 *   db: import('@flowforge/shared').DbPool,
 *   redis?: import('ioredis').Redis | null,
 *   queue?: import('@flowforge/shared').RedisQueue | null,
 *   rateLimiter?: import('@flowforge/shared').TokenBucketRateLimiter,
 * }} deps
 */
export function createStatsRouter({ db, redis, queue, rateLimiter }) {
  const router = Router();

  router.get('/overview', requireApiKey(db, 'jobs:read', rateLimiter), async (req, res) => {
    const stats = await getOverviewStats(db, { tenantId: req.auth.tenantId, redis, queue });
    res.json(stats);
  });

  return router;
}

/**
 * Create `/events` Server-Sent Events (SSE) router for real-time dashboard updates.
 * @param {{
 *   db: import('@flowforge/shared').DbPool,
 *   redis?: import('ioredis').Redis | null,
 *   queue?: import('@flowforge/shared').RedisQueue | null,
 * }} deps
 */
export function createEventsRouter({ db, redis, queue }) {
  const router = Router();

  router.get('/', requireApiKey(db, 'jobs:read'), async (req, res) => {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const tenantId = req.auth.tenantId;
    let closed = false;
    let lastFingerprint = '';

    /** @param {string} event @param {unknown} data */
    const sendEvent = (event, data) => {
      if (closed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const pushSnapshot = async () => {
      if (closed) return;
      try {
        const stats = await getOverviewStats(db, { tenantId, redis, queue });
        const fingerprint = JSON.stringify({
          kpis: stats.kpis,
          top: stats.recentActivity.map((a) => `${a.id}:${a.status}:${a.attempts}:${a.updated_at}`),
        });
        if (fingerprint !== lastFingerprint) {
          lastFingerprint = fingerprint;
          sendEvent('snapshot', stats);
        } else {
          res.write(': keepalive\n\n');
        }
      } catch (err) {
        req.log?.warn({ err, tenant_id: tenantId }, 'sse snapshot failed');
      }
    };

    sendEvent('connected', { ok: true, ts: new Date().toISOString() });
    await pushSnapshot();

    const timer = setInterval(() => {
      void pushSnapshot();
    }, 2_000);

    req.on('close', () => {
      closed = true;
      clearInterval(timer);
      res.end();
    });
  });

  return router;
}


/**
 * Create `/workers` router (`GET /workers`) combining live Redis heartbeats with current running jobs.
 * @param {{
 *   db: import('@flowforge/shared').DbPool,
 *   redis?: import('ioredis').Redis | null,
 *   queue?: import('@flowforge/shared').RedisQueue | null,
 *   rateLimiter?: import('@flowforge/shared').TokenBucketRateLimiter,
 * }} deps
 */
export function createWorkersRouter({ db, redis, queue, rateLimiter }) {
  const router = Router();

  router.get('/', requireApiKey(db, 'jobs:read', rateLimiter), async (req, res) => {
    const tenantId = req.auth.tenantId;
    const runningRes = await db.query(
      `SELECT id, type, queue, locked_by, started_at, lease_expires_at
       FROM jobs
       WHERE tenant_id = $1 AND status = 'RUNNING'
       ORDER BY started_at DESC`,
      [tenantId],
    );

    /** @type {Map<string, Array<Record<string, unknown>>>} */
    const jobsByWorker = new Map();
    for (const j of runningRes.rows) {
      if (!j.locked_by) continue;
      const list = jobsByWorker.get(j.locked_by) ?? [];
      list.push(j);
      jobsByWorker.set(j.locked_by, list);
    }

    /** @type {Array<Record<string, unknown>>} */
    const workers = [];
    if (redis) {
      const activeKey = queue ? queue.activeWorkersKey : 'ff:workers:active';
      const workerIds = await redis.zrange(activeKey, 0, -1);
      for (const workerId of workerIds) {
        const hbKey = queue ? queue.workerHbKey(workerId) : `ff:worker:hb:${workerId}`;
        const raw = await redis.get(hbKey);
        const hb = raw ? JSON.parse(raw) : null;
        workers.push({
          workerId,
          alive: Boolean(hb),
          activeJobs: hb?.activeJobs ?? 0,
          concurrency: hb?.concurrency ?? 0,
          updatedAt: hb?.updatedAt ?? null,
          currentJobs: jobsByWorker.get(workerId) ?? [],
        });
      }
    }

    res.json({ workers });
  });

  return router;
}
