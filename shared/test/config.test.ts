import { describe, expect, it } from 'vitest';
import { baseEnvSchema, ConfigError, parseConfig, redactUrl } from '@flowforge/shared';

const validEnv = {
  DATABASE_URL: 'postgres://flowforge:secret@localhost:5432/flowforge',
  REDIS_URL: 'redis://localhost:6379',
};

describe('parseConfig', () => {
  it('applies defaults and coerces numeric strings', () => {
    const config = parseConfig(baseEnvSchema, { ...validEnv, PG_POOL_MAX: '25' });
    expect(config).toMatchObject({
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      LOG_PRETTY: false,
      PG_POOL_MAX: 25,
      SHUTDOWN_TIMEOUT_MS: 25_000,
    });
  });

  it('parses the string "false" as false (z.coerce.boolean would say true)', () => {
    expect(parseConfig(baseEnvSchema, { ...validEnv, LOG_PRETTY: 'false' }).LOG_PRETTY).toBe(false);
    expect(parseConfig(baseEnvSchema, { ...validEnv, LOG_PRETTY: 'true' }).LOG_PRETTY).toBe(true);
    expect(() => parseConfig(baseEnvSchema, { ...validEnv, LOG_PRETTY: 'yes' })).toThrow(ConfigError);
  });

  it('reports EVERY invalid variable in one error, not just the first', () => {
    let error: unknown;
    try {
      parseConfig(baseEnvSchema, { DATABASE_URL: 'mysql://x', PG_POOL_MAX: '-1', LOG_LEVEL: 'loud' });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const message = (error as Error).message;
    expect(message).toContain('DATABASE_URL');
    expect(message).toContain('REDIS_URL');
    expect(message).toContain('PG_POOL_MAX');
    expect(message).toContain('LOG_LEVEL');
  });

  it('rejects a Redis URL where a Postgres URL is required', () => {
    expect(() => parseConfig(baseEnvSchema, { ...validEnv, DATABASE_URL: validEnv.REDIS_URL })).toThrow(
      /DATABASE_URL: must be a valid PostgreSQL URL/,
    );
  });
});

describe('redactUrl', () => {
  it('hides the password but keeps the rest for debugging', () => {
    expect(redactUrl(validEnv.DATABASE_URL)).toBe('postgres://flowforge:***@localhost:5432/flowforge');
  });

  it('never echoes back an unparseable value (it might contain a secret)', () => {
    expect(redactUrl('not a url with p@ssword')).toBe('[invalid url]');
  });
});
