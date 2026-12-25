import { randomUUID } from 'node:crypto';
import { createHttpWebhookHandler } from './http-webhook.js';
import { HandlerRegistry, JobExecutionError } from './registry.js';

/**
 * Abort-aware sleep so timeouts and graceful shutdown interrupt work immediately.
 * @param {number} ms
 * @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
function abortableSleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal.aborted) {
    return Promise.reject(new JobExecutionError('JOB_ABORTED', 'Job execution aborted', { retryable: true }));
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new JobExecutionError('JOB_ABORTED', 'Job execution aborted', { retryable: true }));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Build a realistic sample handler with configurable duration and failure rate.
 * Payload fields `durationMs` and `failureRate` override defaults per job for easy testing.
 * @param {{
 *   name: string,
 *   errorCode: string,
 *   defaultDurationMs: number,
 *   defaultFailureRate: number,
 *   random: () => number,
 *   buildResult: (payload: Record<string, unknown>, durationMs: number) => Record<string, unknown>,
 * }} spec
 * @returns {import('./registry.js').JobHandler}
 */
function createSampleHandler({ name, errorCode, defaultDurationMs, defaultFailureRate, random, buildResult }) {
  return async (payload, ctx) => {
    const durationMs =
      typeof payload.durationMs === 'number' && payload.durationMs >= 0
        ? Math.trunc(payload.durationMs)
        : defaultDurationMs;

    const failureRate =
      typeof payload.failureRate === 'number' && payload.failureRate >= 0 && payload.failureRate <= 1
        ? payload.failureRate
        : defaultFailureRate;

    ctx.logger.debug({ handler: name, durationMs, failureRate }, 'executing sample handler');
    await abortableSleep(durationMs, ctx.signal);

    if (random() < failureRate) {
      throw new JobExecutionError(errorCode, `${name} simulated failure (rate=${failureRate})`, {
        retryable: true,
      });
    }

    return buildResult(payload, durationMs);
  };
}

/**
 * Create a HandlerRegistry pre-loaded with `send_email`, `generate_report`, and `resize_image`.
 * @param {{
 *   defaultDurationMs?: number,
 *   defaultFailureRate?: number,
 *   random?: () => number,
 * }} [options]
 * @returns {HandlerRegistry}
 */
export function createDefaultRegistry(options = {}) {
  const defaultDurationMs = options.defaultDurationMs ?? 150;
  const defaultFailureRate = options.defaultFailureRate ?? 0;
  const random = options.random ?? Math.random;

  const registry = new HandlerRegistry();

  registry.register(
    'send_email',
    createSampleHandler({
      name: 'send_email',
      errorCode: 'SMTP_DELIVERY_FAILED',
      defaultDurationMs,
      defaultFailureRate,
      random,
      buildResult: (payload, durationMs) => ({
        messageId: `msg_${randomUUID().slice(0, 12)}`,
        to: typeof payload.to === 'string' ? payload.to : 'user@example.com',
        subject: typeof payload.subject === 'string' ? payload.subject : 'FlowForge Notification',
        sentAt: new Date().toISOString(),
        durationMs,
      }),
    }),
  );

  registry.register(
    'generate_report',
    createSampleHandler({
      name: 'generate_report',
      errorCode: 'REPORT_GENERATION_FAILED',
      defaultDurationMs: Math.round(defaultDurationMs * 1.5),
      defaultFailureRate,
      random,
      buildResult: (payload, durationMs) => ({
        reportId: `rep_${randomUUID().slice(0, 12)}`,
        format: typeof payload.format === 'string' ? payload.format : 'pdf',
        rowsProcessed: typeof payload.rows === 'number' ? payload.rows : 1_250,
        generatedAt: new Date().toISOString(),
        durationMs,
      }),
    }),
  );

  registry.register(
    'resize_image',
    createSampleHandler({
      name: 'resize_image',
      errorCode: 'IMAGE_PROCESSING_FAILED',
      defaultDurationMs,
      defaultFailureRate,
      random,
      buildResult: (payload, durationMs) => ({
        imageId: `img_${randomUUID().slice(0, 12)}`,
        width: typeof payload.width === 'number' ? payload.width : 1024,
        height: typeof payload.height === 'number' ? payload.height : 768,
        format: typeof payload.format === 'string' ? payload.format : 'webp',
        bytesSaved: 184_320,
        processedAt: new Date().toISOString(),
        durationMs,
      }),
    }),
  );

  registry.register('http_webhook', createHttpWebhookHandler());

  return registry;
}
