import { describe, expect, it } from 'vitest';
import { createLogger } from '@flowforge/shared';
import { createDefaultRegistry } from '../src/handlers/sample-handlers.js';
import { JobExecutionError } from '../src/handlers/registry.js';

const logger = createLogger({ service: 'handler-test', level: 'silent' });

function makeCtx(signal = new AbortController().signal) {
  return {
    jobId: 'job-1',
    tenantId: 'tenant-1',
    queue: 'default',
    type: 'send_email',
    attempt: 1,
    leaseVersion: 1,
    workerId: 'w-test',
    signal,
    logger,
  };
}

describe('sample handlers', () => {
  it('registers send_email, generate_report, and resize_image', () => {
    const registry = createDefaultRegistry();
    expect(registry.types()).toEqual(['send_email', 'generate_report', 'resize_image']);
  });

  it('executes each sample handler and returns structured results', async () => {
    const registry = createDefaultRegistry({ defaultDurationMs: 5, defaultFailureRate: 0 });

    const email = await registry.get('send_email')({ to: 'a@b.com', subject: 'Hi' }, makeCtx());
    expect(email).toMatchObject({ to: 'a@b.com', subject: 'Hi', durationMs: 5 });

    const report = await registry.get('generate_report')({ format: 'csv', rows: 500 }, makeCtx());
    expect(report).toMatchObject({ format: 'csv', rowsProcessed: 500 });

    const image = await registry.get('resize_image')({ width: 800, height: 600 }, makeCtx());
    expect(image).toMatchObject({ width: 800, height: 600, format: 'webp' });
  });

  it('respects configurable failureRate', async () => {
    const alwaysFail = createDefaultRegistry({
      defaultDurationMs: 0,
      defaultFailureRate: 0.5,
      random: () => 0.1,
    });
    await expect(alwaysFail.get('send_email')({}, makeCtx())).rejects.toThrow(JobExecutionError);

    const neverFail = createDefaultRegistry({
      defaultDurationMs: 0,
      defaultFailureRate: 0.5,
      random: () => 0.9,
    });
    await expect(neverFail.get('send_email')({}, makeCtx())).resolves.toHaveProperty('messageId');
  });

  it('aborts immediately when AbortSignal fires', async () => {
    const registry = createDefaultRegistry({ defaultDurationMs: 5_000, defaultFailureRate: 0 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);

    const started = Date.now();
    await expect(registry.get('generate_report')({}, makeCtx(ac.signal))).rejects.toThrow(/aborted/i);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
