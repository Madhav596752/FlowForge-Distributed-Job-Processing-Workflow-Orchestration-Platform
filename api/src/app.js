import { randomUUID } from 'node:crypto';
import { createMetrics, refreshClusterGauges } from '@flowforge/shared';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { AppError } from './errors.js';
import { createDlqRouter } from './jobs/dlq-router.js';
import { createJobsRouter } from './jobs/router.js';
import { createEventsRouter, createStatsRouter, createWorkersRouter } from './jobs/stats-router.js';
import { createApiKeysRouter, createAuditLogsRouter } from './keys/router.js';
import { createSchedulesRouter } from './schedules/router.js';
import { createWorkflowsRouter } from './workflows/router.js';

/** @typedef {import('@flowforge/shared').Logger} Logger */
/** @typedef {import('@flowforge/shared').ReadinessReport} ReadinessReport */

/**
 * @typedef {Object} AppDependencies
 * @property {Logger} logger
 * @property {import('@flowforge/shared').DbPool} [db]
 * @property {import('ioredis').Redis} [redis]
 * @property {import('@flowforge/shared').RedisQueue} [queue]
 * @property {import('@flowforge/shared').TokenBucketRateLimiter} [rateLimiter]
 * @property {ReturnType<typeof createMetrics>} [metrics]
 * @property {string} [bodyLimit]
 * @property {() => Promise<ReadinessReport>} checkReadiness Injected so tests can simulate a dead dependency.
 * @property {() => boolean} isShuttingDown
 */

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Build the Express application with health/readiness probes and structured request logging.
 * @param {AppDependencies} deps
 * @returns {import('express').Express}
 */
export function createApp(deps) {
  const app = express();
  const metrics = deps.metrics ?? createMetrics('api');
  app.disable('x-powered-by');
  app.use(helmet());

  app.use(
    pinoHttp({
      logger: deps.logger,
      // Reuse the caller's request id (if sane) so one request can be traced across services.
      genReqId: (req, res) => {
        const incoming = req.headers['x-request-id'];
        const id = typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming) ? incoming : randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      // Probes and /metrics scrape hit these every few seconds; logging them would drown real traffic.
      autoLogging: { ignore: (req) => req.url === '/health' || req.url === '/ready' || req.url === '/metrics' },
    }),
  );
  app.use((req, res, next) => {
    res.on('finish', () => {
      if (req.path === '/metrics') return;
      const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : req.path;
      metrics.httpRequests.inc({ method: req.method, route, status_code: String(res.statusCode) });
    });
    next();
  });
  app.use(express.json({ limit: deps.bodyLimit ?? '256kb' }));

  /**
   * Liveness: "is the process alive?" Never checks dependencies — a DB outage must not
   * make Kubernetes restart every healthy API pod in a loop.
   */
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  /** Readiness: "should the load balancer send me traffic?" */
  app.get('/ready', async (_req, res) => {
    if (deps.isShuttingDown()) {
      res.status(503).json({ ready: false, reason: 'shutting_down' });
      return;
    }
    const report = await deps.checkReadiness();
    res.status(report.ready ? 200 : 503).json(report);
  });

  app.get('/metrics', async (_req, res, next) => {
    try {
      await refreshClusterGauges({ db: deps.db, redis: deps.redis, queue: deps.queue, metrics });
      res.setHeader('Content-Type', metrics.register.contentType);
      res.send(await metrics.register.metrics());
    } catch (err) {
      next(err);
    }
  });

  if (deps.db) {
    app.use('/jobs', createJobsRouter({ db: deps.db, queue: deps.queue, rateLimiter: deps.rateLimiter, metrics }));
    app.use('/dlq', createDlqRouter({ db: deps.db, queue: deps.queue, rateLimiter: deps.rateLimiter }));
    app.use('/schedules', createSchedulesRouter({ db: deps.db, rateLimiter: deps.rateLimiter }));
    app.use('/workflows', createWorkflowsRouter({ db: deps.db, rateLimiter: deps.rateLimiter }));
    app.use('/api-keys', createApiKeysRouter({ db: deps.db, rateLimiter: deps.rateLimiter }));
    app.use('/audit-logs', createAuditLogsRouter({ db: deps.db, rateLimiter: deps.rateLimiter }));
    app.use('/stats', createStatsRouter({ db: deps.db, redis: deps.redis, queue: deps.queue, rateLimiter: deps.rateLimiter }));
    app.use('/workers', createWorkersRouter({ db: deps.db, redis: deps.redis, queue: deps.queue, rateLimiter: deps.rateLimiter }));
    app.use('/events', createEventsRouter({ db: deps.db, redis: deps.redis, queue: deps.queue }));
  }

  app.use((req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}` } });
  });

  /** @type {import('express').ErrorRequestHandler} */
  const errorHandler = (err, req, res, _next) => {
    const requestId = typeof req.id === 'string' ? req.id : undefined;

    if (err instanceof AppError) {
      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          ...(requestId ? { requestId } : {}),
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      });
      return;
    }

    // body-parser errors (invalid JSON, payload too large) carry a 4xx status.
    const status =
      typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number' ? err.status : 500;
    if (status >= 500) {
      req.log.error({ err }, 'unhandled request error');
      res.status(500).json({
        error: {
          code: 'INTERNAL',
          message: 'Internal server error',
          ...(requestId ? { requestId } : {}),
        },
      });
      return;
    }
    res.status(status).json({
      error: {
        code: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST',
        message: err.message,
        ...(requestId ? { requestId } : {}),
      },
    });
  };
  app.use(errorHandler);

  return app;
}
