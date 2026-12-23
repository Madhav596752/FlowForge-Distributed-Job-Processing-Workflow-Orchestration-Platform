import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { checkReadiness, createLogger } from '@flowforge/shared';
import { createApp } from '../src/app.js';

const logger = createLogger({ service: 'api-test', level: 'silent' });

function appWith(options: { postgresUp?: boolean; redisUp?: boolean; shuttingDown?: boolean } = {}) {
  const { postgresUp = true, redisUp = true, shuttingDown = false } = options;
  return createApp({
    logger,
    checkReadiness: () =>
      checkReadiness({
        postgres: () => (postgresUp ? Promise.resolve() : Promise.reject(new Error('connection refused'))),
        redis: () => (redisUp ? Promise.resolve() : Promise.reject(new Error('ECONNRESET'))),
      }),
    isShuttingDown: () => shuttingDown,
  });
}

describe('GET /health', () => {
  it('is 200 even when dependencies are down (liveness != readiness)', async () => {
    const res = await request(appWith({ postgresUp: false, redisUp: false })).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });
});

describe('GET /ready', () => {
  it('is 200 when Postgres and Redis both answer', async () => {
    const res = await request(appWith()).get('/ready');
    expect(res.status).toBe(200);
    const body = res.body as { ready: boolean; checks: Record<string, { status: string; error?: string }> };
    expect(body.ready).toBe(true);
    expect(body.checks.postgres?.status).toBe('up');
    expect(body.checks.redis?.status).toBe('up');
  });

  it('is 503 and names the broken dependency when Redis is down', async () => {
    const res = await request(appWith({ redisUp: false })).get('/ready');
    expect(res.status).toBe(503);
    const body = res.body as { ready: boolean; checks: Record<string, { status: string; error?: string }> };
    expect(body.ready).toBe(false);
    expect(body.checks.redis).toMatchObject({ status: 'down', error: 'ECONNRESET' });
    expect(body.checks.postgres?.status).toBe('up');
  });

  it('is 503 while shutting down so the load balancer drains traffic', async () => {
    const res = await request(appWith({ shuttingDown: true })).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ ready: false, reason: 'shutting_down' });
  });
});

describe('error handling', () => {
  it('returns JSON 404 for unknown routes', async () => {
    const res = await request(appWith()).get('/nope');
    expect(res.status).toBe(404);
    const body = res.body as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns 400 (not 500) for malformed JSON bodies', async () => {
    const res = await request(appWith()).post('/nope').set('content-type', 'application/json').send('{"broken"');
    expect(res.status).toBe(400);
    const body = res.body as { error: { code: string } };
    expect(body.error.code).toBe('BAD_REQUEST');
  });

  it('propagates a safe x-request-id and replaces an unsafe one', async () => {
    const ok = await request(appWith()).get('/health').set('x-request-id', 'abc-123');
    expect(ok.headers['x-request-id']).toBe('abc-123');
    const bad = await request(appWith()).get('/health').set('x-request-id', 'bad id <script>');
    expect(bad.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});
