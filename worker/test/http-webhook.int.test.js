import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDbPool,
  createLogger,
  createRedis,
  Migrator,
  OutboxRelay,
  RedisQueue,
  withTransaction,
} from '@flowforge/shared';
import { createTestDatabase, repoMigrationsDir } from '../../shared/test/helpers/test-db.js';
import { createHttpWebhookHandler } from '../src/handlers/http-webhook.js';
import { HandlerRegistry } from '../src/handlers/registry.js';
import { Worker } from '../src/worker.js';

const logger = createLogger({ service: 'webhook-int-test', level: 'silent' });
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const redisPrefix = `ff-wh-${randomUUID().slice(0, 8)}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('http_webhook end-to-end with Postgres + Redis', () => {
  /** @type {import('../../shared/test/helpers/test-db.js').TestDatabase} */
  let testDb;
  /** @type {import('@flowforge/shared').DbPool} */
  let db;
  /** @type {import('ioredis').Redis} */
  let redis;
  /** @type {string} */
  let tenantId;
  /** @type {import('node:http').Server} */
  let server;
  /** @type {string} */
  let baseUrl;
  let flakyHits = 0;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await new Migrator({ connectionString: testDb.url, migrationsDir: repoMigrationsDir, logger }).up();
    db = createDbPool({
      connectionString: testDb.url,
      max: 10,
      applicationName: 'flowforge-webhook-int-test',
      logger,
    });
    redis = createRedis({ url: redisUrl, connectionName: 'flowforge-webhook-int-test', logger });
    await redis.connect();

    const { rows } = await db.query(
      `INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id`,
      [`wh-${randomUUID().slice(0, 8)}`, 'Webhook Test Tenant'],
    );
    tenantId = rows[0].id;

    server = createServer(async (req, res) => {
      if (req.url === '/flaky') {
        flakyHits += 1;
        if (flakyHits <= 2) {
          res.writeHead(500);
          res.end(`fail-${flakyHits}`);
          return;
        }
        res.writeHead(200);
        res.end('ok-on-3rd');
        return;
      }
      res.writeHead(400);
      res.end('bad-input');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(async () => {
    flakyHits = 0;
    await db.query('DELETE FROM jobs WHERE tenant_id = $1', [tenantId]);
    const keys = await redis.keys(`${redisPrefix}:*`);
    if (keys.length > 0) await redis.del(...keys);
  });

  afterAll(async () => {
    await new Promise((resolve) => server?.close(resolve));
    const keys = await redis?.keys(`${redisPrefix}:*`);
    if (keys?.length) await redis.del(...keys);
    await redis?.quit();
    await db?.end();
    await testDb?.drop();
  });

  it('retries 500s, succeeds on attempt 3, and stores trimmed response in every job_attempts row', async () => {
    let jobId;
    await withTransaction(db, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO jobs (tenant_id, queue, type, payload, max_attempts)
         VALUES ($1, 'default', 'http_webhook', $2::jsonb, 4) RETURNING id`,
        [tenantId, JSON.stringify({ url: `${baseUrl}/flaky`, body: { hello: 'world' } })],
      );
      jobId = rows[0].id;
      await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [jobId]);
    });

    const registry = new HandlerRegistry().register(
      'http_webhook',
      createHttpWebhookHandler({
        secret: 'int-secret',
        allowedHosts: ['127.0.0.1'],
        allowPrivateUrls: true,
      }),
    );
    const queue = new RedisQueue(redis, { keyPrefix: redisPrefix });
    const relay = new OutboxRelay({ db, queue, logger, pollIntervalMs: 20 });
    const worker = new Worker({
      workerId: `wh-worker-${randomUUID().slice(0, 6)}`,
      db,
      queue,
      registry,
      logger,
      queues: ['default'],
      concurrency: 2,
      pollIntervalMs: 20,
      retryBaseMs: 40,
      retryMaxMs: 80,
      retryJitter: false,
    });

    relay.start();
    worker.start();
    try {
      const deadline = Date.now() + 8_000;
      let status = '';
      while (Date.now() < deadline) {
        const { rows } = await db.query('SELECT status FROM jobs WHERE id = $1', [jobId]);
        status = rows[0].status;
        if (status === 'COMPLETED') break;
        await sleep(40);
      }
      expect(status).toBe('COMPLETED');

      const { rows: attempts } = await db.query(
        `SELECT attempt_number, status, response FROM job_attempts WHERE job_id = $1 ORDER BY attempt_number`,
        [jobId],
      );
      expect(attempts).toHaveLength(3);
      expect(attempts[0]).toMatchObject({ attempt_number: 1, status: 'FAILED', response: { status: 500, body: 'fail-1' } });
      expect(attempts[1]).toMatchObject({ attempt_number: 2, status: 'FAILED', response: { status: 500, body: 'fail-2' } });
      expect(attempts[2]).toMatchObject({ attempt_number: 3, status: 'SUCCEEDED', response: { status: 200, body: 'ok-on-3rd' } });
    } finally {
      await worker.stop();
      await relay.stop();
    }
  });

  it('moves 400 webhook failure straight to DEAD_LETTER without retrying', async () => {
    let jobId;
    await withTransaction(db, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO jobs (tenant_id, queue, type, payload, max_attempts)
         VALUES ($1, 'default', 'http_webhook', $2::jsonb, 5) RETURNING id`,
        [tenantId, JSON.stringify({ url: `${baseUrl}/bad`, body: { x: 1 } })],
      );
      jobId = rows[0].id;
      await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [jobId]);
    });

    const registry = new HandlerRegistry().register(
      'http_webhook',
      createHttpWebhookHandler({
        secret: 'int-secret',
        allowedHosts: ['127.0.0.1'],
        allowPrivateUrls: true,
      }),
    );
    const queue = new RedisQueue(redis, { keyPrefix: redisPrefix });
    const relay = new OutboxRelay({ db, queue, logger, pollIntervalMs: 20 });
    const worker = new Worker({
      workerId: `wh-400-${randomUUID().slice(0, 6)}`,
      db,
      queue,
      registry,
      logger,
      queues: ['default'],
      concurrency: 1,
      pollIntervalMs: 20,
    });

    relay.start();
    worker.start();
    try {
      const deadline = Date.now() + 5_000;
      let status = '';
      while (Date.now() < deadline) {
        const { rows } = await db.query('SELECT status FROM jobs WHERE id = $1', [jobId]);
        status = rows[0].status;
        if (status === 'DEAD_LETTER') break;
        await sleep(40);
      }
      expect(status).toBe('DEAD_LETTER');

      const { rows: attempts } = await db.query(
        `SELECT attempt_number, status, error_code, response FROM job_attempts WHERE job_id = $1 ORDER BY attempt_number`,
        [jobId],
      );
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({
        attempt_number: 1,
        status: 'FAILED',
        error_code: 'WEBHOOK_CLIENT_ERROR',
        response: { status: 400, body: 'bad-input' },
      });
    } finally {
      await worker.stop();
      await relay.stop();
    }
  });
});
