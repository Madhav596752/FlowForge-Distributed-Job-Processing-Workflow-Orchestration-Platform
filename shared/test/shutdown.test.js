import { describe, expect, it } from 'vitest';
import { createLogger, ShutdownManager } from '@flowforge/shared';

const logger = createLogger({ service: 'test', level: 'silent' });

describe('ShutdownManager', () => {
  it('runs hooks in reverse registration order (last opened, first closed)', async () => {
    /** @type {string[]} */
    const order = [];
    const manager = new ShutdownManager(logger, 1_000);
    manager.register('postgres', () => void order.push('postgres'));
    manager.register('redis', () => void order.push('redis'));
    manager.register('http-server', () => void order.push('http-server'));

    await expect(manager.shutdown('test')).resolves.toBe('clean');
    expect(order).toEqual(['http-server', 'redis', 'postgres']);
  });

  it('is idempotent: a second signal does not run hooks twice', async () => {
    let calls = 0;
    const manager = new ShutdownManager(logger, 1_000);
    manager.register('counter', () => {
      calls += 1;
    });

    const [a, b] = await Promise.all([manager.shutdown('SIGTERM'), manager.shutdown('SIGINT')]);
    expect([a, b]).toEqual(['clean', 'clean']);
    expect(calls).toBe(1);
    expect(manager.isShuttingDown).toBe(true);
  });

  it('keeps closing remaining resources when one hook throws', async () => {
    /** @type {string[]} */
    const closed = [];
    const manager = new ShutdownManager(logger, 1_000);
    manager.register('postgres', () => void closed.push('postgres'));
    manager.register('broken', () => {
      throw new Error('boom');
    });

    await expect(manager.shutdown('test')).resolves.toBe('hook_failed');
    expect(closed).toEqual(['postgres']);
  });

  it('gives up after the timeout instead of hanging forever', async () => {
    const manager = new ShutdownManager(logger, 50);
    manager.register('stuck', () => new Promise(() => undefined));

    const startedAt = Date.now();
    await expect(manager.shutdown('test')).resolves.toBe('timed_out');
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });
});
