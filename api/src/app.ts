import { randomUUID } from 'node:crypto';
import type { Logger, ReadinessReport } from '@flowforge/shared';
import express, { type ErrorRequestHandler, type Express } from 'express';
import { pinoHttp } from 'pino-http';

export interface AppDependencies {
  logger: Logger;
  /** Checks Postgres + Redis. Injected so tests can simulate a dead dependency. */
  checkReadiness: () => Promise<ReadinessReport>;
  isShuttingDown: () => boolean;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export function createApp(deps: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');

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
      // Probes hit these every few seconds; logging them would drown real traffic.
      autoLogging: { ignore: (req) => req.url === '/health' || req.url === '/ready' },
    }),
  );
  app.use(express.json({ limit: '1mb' }));

  /** Liveness: "is the process alive?" Never checks dependencies — a DB outage must not
   *  make Kubernetes restart every healthy API pod in a loop. */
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

  app.use((req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}` } });
  });

  const errorHandler: ErrorRequestHandler = (err: unknown, req, res, _next) => {
    // body-parser errors (invalid JSON, payload too large) carry a 4xx status.
    const status =
      typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number' ? err.status : 500;
    if (status >= 500) {
      req.log.error({ err }, 'unhandled request error');
      res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal server error' } });
      return;
    }
    res.status(status).json({ error: { code: 'BAD_REQUEST', message: (err as Error).message } });
  };
  app.use(errorHandler);

  return app;
}
