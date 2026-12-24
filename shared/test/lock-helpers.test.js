import { describe, expect, it, vi } from 'vitest';
import { RedisQueue, readyQueueKey } from '@flowforge/shared';

function createMockRedis() {
  return {
    eval: vi.fn(async () => 1),
    zrem: vi.fn(async () => 1),
    zrangebyscore: vi.fn(async () => []),
    del: vi.fn(async () => 1),
    sadd: vi.fn(async () => 1),
    srem: vi.fn(async () => 1),
    set: vi.fn(async () => 'OK'),
  };
}

describe('RedisQueue lock & key helpers', () => {
  it('derives deterministic prefixed queue, lease, and concurrency keys', () => {
    const queue = new RedisQueue(createMockRedis(), { keyPrefix: 'testff' });

    expect(readyQueueKey('emails', 'high')).toBe('ff:queue:ready:emails:high');
    expect(queue.readyKey('emails', 'high')).toBe('testff:queue:ready:emails:high');
    expect(queue.leaseKey('job-123')).toBe('testff:lease:job-123');
    expect(queue.workerHbKey('worker-1')).toBe('testff:worker:hb:worker-1');
    expect(queue.typeConcurrencyKey('send_email')).toBe('testff:concurrency:type:send_email');
    expect(queue.processingKey).toBe('testff:queue:processing');
    expect(queue.delayedKey).toBe('testff:queue:delayed');
    expect(queue.dlqKey).toBe('testff:queue:dlq');
  });

  it('short-circuits dequeue when readyKeys is empty without hitting Redis', async () => {
    const redis = createMockRedis();
    const queue = new RedisQueue(redis);

    const jobId = await queue.dequeue({
      readyKeys: [],
      workerId: 'w-1',
      leaseToken: 'tok-1',
      leaseTtlMs: 5000,
    });

    expect(jobId).toBeNull();
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('passes workerId:leaseToken lock value on dequeue, renewLease, and ack', async () => {
    const redis = createMockRedis();
    const queue = new RedisQueue(redis, { keyPrefix: 'ff' });

    redis.eval.mockResolvedValueOnce('job-42');
    const popped = await queue.dequeue({
      readyKeys: ['ff:queue:ready:default:high', 'ff:queue:ready:default:normal'],
      workerId: 'w-1',
      leaseToken: 'tok-abc',
      leaseTtlMs: 3000,
    });
    expect(popped).toBe('job-42');
    expect(redis.eval).toHaveBeenLastCalledWith(
      expect.stringContaining('LPOP'),
      3,
      'ff:queue:processing',
      'ff:queue:ready:default:high',
      'ff:queue:ready:default:normal',
      'ff:lease:',
      'w-1:tok-abc',
      '3000',
    );

    redis.eval.mockResolvedValueOnce(1);
    expect(
      await queue.renewLease({
        jobId: 'job-42',
        workerId: 'w-1',
        leaseToken: 'tok-abc',
        leaseTtlMs: 4000,
      }),
    ).toBe(true);
    expect(redis.eval).toHaveBeenLastCalledWith(
      expect.stringContaining('PEXPIRE'),
      2,
      'ff:queue:processing',
      'ff:lease:job-42',
      'job-42',
      'w-1:tok-abc',
      '4000',
    );

    redis.eval.mockResolvedValueOnce(0);
    expect(
      await queue.ack({
        jobId: 'job-42',
        workerId: 'w-1',
        leaseToken: 'stale-token',
      }),
    ).toBe(false);
    expect(redis.eval).toHaveBeenLastCalledWith(
      expect.any(String),
      3,
      'ff:queue:processing',
      'ff:lease:job-42',
      'ff:dedupe:job-42',
      'job-42',
      'w-1:stale-token',
    );
  });

  it('acquires, renews, and releases per-job-type concurrency slots', async () => {
    const redis = createMockRedis();
    const queue = new RedisQueue(redis, { keyPrefix: 'ff' });

    redis.eval.mockResolvedValueOnce(1);
    expect(
      await queue.acquireTypeSlot({ jobType: 'send_email', jobId: 'j1', limit: 2, leaseTtlMs: 5000 }),
    ).toBe(true);

    redis.eval.mockResolvedValueOnce(0);
    expect(
      await queue.renewTypeSlot({ jobType: 'send_email', jobId: 'j1', leaseTtlMs: 5000 }),
    ).toBe(false);

    await queue.releaseTypeSlot({ jobType: 'send_email', jobId: 'j1' });
    expect(redis.zrem).toHaveBeenCalledWith('ff:concurrency:type:send_email', 'j1');
  });
});
