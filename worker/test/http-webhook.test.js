import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '@flowforge/shared';
import {
  createHttpWebhookHandler,
  isPrivateIp,
  verifyWebhookSignature,
} from '../src/handlers/http-webhook.js';
import { JobExecutionError } from '../src/handlers/registry.js';

const SECRET = 'test-webhook-shared-secret';
const logger = createLogger({ service: 'webhook-unit-test', level: 'silent' });

/** @param {string} jobId */
function makeCtx(jobId = 'job-123') {
  return {
    jobId,
    tenantId: 'tenant-1',
    queue: 'default',
    type: 'http_webhook',
    attempt: 1,
    leaseVersion: 1,
    workerId: 'w-test',
    signal: new AbortController().signal,
    logger,
  };
}

describe('http_webhook handler', () => {
  /** @type {import('node:http').Server} */
  let server;
  /** @type {string} */
  let baseUrl;
  /** @type {Array<{ path: string, method: string, headers: import('node:http').IncomingHttpHeaders, body: string }>} */
  let received = [];
  let flakyCount = 0;

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      received.push({ path: req.url ?? '/', method: req.method ?? '', headers: req.headers, body: rawBody });

      if (req.url === '/ok-large') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('x'.repeat(2500));
        return;
      }

      if (req.url === '/flaky') {
        flakyCount += 1;
        if (flakyCount === 1) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end('{"error":"temp outage"}');
          return;
        }
        if (flakyCount === 2) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end('{"error":"rate limited"}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }

      if (req.url === '/bad-request') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end('{"error":"invalid payload"}');
        return;
      }

      if (req.url === '/slow') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200);
            res.end('late');
          }
        }, 500);
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('POSTs JSON with HMAC signature, Idempotency-Key, custom headers, and trims response to 1 KB', async () => {
    received = [];
    const handler = createHttpWebhookHandler({
      secret: SECRET,
      allowedHosts: ['127.0.0.1'],
      allowPrivateUrls: true,
    });

    const result = await handler(
      {
        url: `${baseUrl}/ok-large`,
        body: { event: 'order.paid', amount: 4900 },
        headers: { 'X-Custom-Source': 'unit-test', 'Idempotency-Key': 'should-be-ignored' },
      },
      makeCtx('job-abc-999'),
    );

    expect(result.status).toBe(200);
    expect(Buffer.byteLength(result.body, 'utf8')).toBe(1024);
    expect(result.response).toEqual({ status: 200, body: 'x'.repeat(1024) });

    const req = received[0];
    expect(req.method).toBe('POST');
    expect(req.headers['idempotency-key']).toBe('job-abc-999');
    expect(req.headers['x-custom-source']).toBe('unit-test');
    expect(req.body).toBe(JSON.stringify({ event: 'order.paid', amount: 4900 }));

    const ts = String(req.headers['x-flowforge-timestamp']);
    const sig = String(req.headers['x-flowforge-signature']);
    expect(verifyWebhookSignature({ secret: SECRET, timestamp: ts, rawBody: req.body, signature: sig })).toBe(true);
    // Tampered body / wrong secret must fail verification
    expect(
      verifyWebhookSignature({ secret: SECRET, timestamp: ts, rawBody: '{"event":"tampered"}', signature: sig }),
    ).toBe(false);
    expect(verifyWebhookSignature({ secret: 'wrong-secret', timestamp: ts, rawBody: req.body, signature: sig })).toBe(
      false,
    );
  });

  it('retries on 503 and 429, then succeeds on 3rd call', async () => {
    flakyCount = 0;
    const handler = createHttpWebhookHandler({
      secret: SECRET,
      allowedHosts: ['127.0.0.1'],
      allowPrivateUrls: true,
    });

    try {
      await handler({ url: `${baseUrl}/flaky`, body: { step: 1 } }, makeCtx('job-flaky'));
      expect.unreachable('first call should fail with 503');
    } catch (err) {
      expect(err).toBeInstanceOf(JobExecutionError);
      expect(err.retryable).toBe(true);
      expect(err.response).toEqual({ status: 503, body: '{"error":"temp outage"}' });
    }

    try {
      await handler({ url: `${baseUrl}/flaky`, body: { step: 1 } }, makeCtx('job-flaky'));
      expect.unreachable('second call should fail with 429');
    } catch (err) {
      expect(err).toBeInstanceOf(JobExecutionError);
      expect(err.retryable).toBe(true);
      expect(err.response).toEqual({ status: 429, body: '{"error":"rate limited"}' });
    }

    const ok = await handler({ url: `${baseUrl}/flaky`, body: { step: 1 } }, makeCtx('job-flaky'));
    expect(ok.status).toBe(200);
    expect(ok.response).toEqual({ status: 200, body: '{"ok":true}' });
  });

  it('does NOT retry on 400 Bad Request', async () => {
    const handler = createHttpWebhookHandler({
      secret: SECRET,
      allowedHosts: ['127.0.0.1'],
      allowPrivateUrls: true,
    });

    try {
      await handler({ url: `${baseUrl}/bad-request`, body: { bad: true } }, makeCtx('job-400'));
      expect.unreachable('should fail with 400');
    } catch (err) {
      expect(err).toBeInstanceOf(JobExecutionError);
      expect(err.code).toBe('WEBHOOK_CLIENT_ERROR');
      expect(err.retryable).toBe(false);
      expect(err.response).toEqual({ status: 400, body: '{"error":"invalid payload"}' });
    }
  });

  it('blocks hosts not in ALLOWED_WEBHOOK_HOSTS without sending a request', async () => {
    received = [];
    const handler = createHttpWebhookHandler({
      secret: SECRET,
      allowedHosts: ['hooks.example.com'],
      allowPrivateUrls: true,
    });

    try {
      await handler({ url: `${baseUrl}/ok`, body: { test: true } }, makeCtx('job-blocked'));
      expect.unreachable('should reject unallowlisted host');
    } catch (err) {
      expect(err).toBeInstanceOf(JobExecutionError);
      expect(err.code).toBe('WEBHOOK_HOST_NOT_ALLOWED');
      expect(err.retryable).toBe(false);
    }
    expect(received).toHaveLength(0);
  });

  it('blocks private IP addresses in production mode and retries on timeout', async () => {
    expect(isPrivateIp('127.0.0.1')).toBe(true);
    expect(isPrivateIp('10.0.0.5')).toBe(true);
    expect(isPrivateIp('169.254.169.254')).toBe(true);
    expect(isPrivateIp('172.16.0.1')).toBe(true);
    expect(isPrivateIp('192.168.1.1')).toBe(true);
    expect(isPrivateIp('::1')).toBe(true);
    expect(isPrivateIp('93.184.216.34')).toBe(false);

    const prodHandler = createHttpWebhookHandler({
      secret: SECRET,
      allowedHosts: ['127.0.0.1'],
      allowPrivateUrls: false,
    });
    await expect(
      prodHandler({ url: `${baseUrl}/ok`, body: {} }, makeCtx('job-ssrf')),
    ).rejects.toMatchObject({ code: 'WEBHOOK_PRIVATE_IP_BLOCKED', retryable: false });

    const timeoutHandler = createHttpWebhookHandler({
      secret: SECRET,
      allowedHosts: ['127.0.0.1'],
      allowPrivateUrls: true,
      timeoutMs: 80,
    });
    await expect(
      timeoutHandler({ url: `${baseUrl}/slow`, body: {} }, makeCtx('job-timeout')),
    ).rejects.toMatchObject({ code: 'WEBHOOK_TIMEOUT', retryable: true });
  });
});
