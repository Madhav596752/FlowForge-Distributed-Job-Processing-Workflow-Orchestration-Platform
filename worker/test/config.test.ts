import { describe, expect, it } from 'vitest';
import { ConfigError, parseConfig } from '@flowforge/shared';
import { workerConfigSchema } from '../src/config.js';

const env = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
};

describe('workerConfigSchema', () => {
  it('accepts heartbeat interval <= half the lease TTL', () => {
    const config = parseConfig(workerConfigSchema, {
      ...env,
      WORKER_LEASE_TTL_MS: '30000',
      WORKER_HEARTBEAT_INTERVAL_MS: '15000',
    });
    expect(config.WORKER_HEARTBEAT_INTERVAL_MS).toBe(15_000);
    expect(config.WORKER_CONCURRENCY).toBe(10);
  });

  it('rejects a heartbeat so slow that one hiccup would expire the lease', () => {
    expect(() =>
      parseConfig(workerConfigSchema, {
        ...env,
        WORKER_LEASE_TTL_MS: '10000',
        WORKER_HEARTBEAT_INTERVAL_MS: '8000',
      }),
    ).toThrow(ConfigError);
  });
});
