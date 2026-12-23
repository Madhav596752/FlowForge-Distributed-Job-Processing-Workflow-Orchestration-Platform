import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

/**
 * Environment configuration.
 *
 * Rule: a service must crash at boot with a readable message if its config is wrong,
 * instead of crashing at 3 AM when the first job touches the bad value ("fail fast").
 */

/** @typedef {'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent'} LogLevel */
/** @typedef {z.infer<typeof baseEnvSchema>} BaseConfig */

export class ConfigError extends Error {
  name = 'ConfigError';
}

/**
 * Build a Zod schema validating URLs against allowed protocols.
 * @param {readonly string[]} protocols
 * @param {string} label
 */
function urlWithProtocol(protocols, label) {
  return z.string().refine(
    (value) => {
      try {
        return protocols.includes(new URL(value).protocol);
      } catch {
        return false;
      }
    },
    { message: `must be a valid ${label} URL (${protocols.map((p) => `${p}//`).join(' or ')})` },
  );
}

export const postgresUrlSchema = urlWithProtocol(['postgres:', 'postgresql:'], 'PostgreSQL');
export const redisUrlSchema = urlWithProtocol(['redis:', 'rediss:'], 'Redis');

/**
 * Env vars are ALWAYS strings. `z.coerce.boolean()` would turn the string "false" into `true`
 * (any non-empty string is truthy), so booleans are parsed explicitly.
 */
export const booleanFromEnv = z
  .enum(['true', 'false'], { message: "must be 'true' or 'false'" })
  .transform((value) => value === 'true');

export const positiveInt = z.coerce.number().int().positive();

export const logLevelSchema = z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

/** Settings every backend process needs. Services `.extend()` this with their own keys. */
export const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: logLevelSchema.default('info'),
  LOG_PRETTY: booleanFromEnv.default(false),
  DATABASE_URL: postgresUrlSchema,
  REDIS_URL: redisUrlSchema,
  PG_POOL_MAX: positiveInt.max(100).default(10),
  SHUTDOWN_TIMEOUT_MS: positiveInt.max(120_000).default(25_000),
});

/**
 * Validate an env object against a Zod schema. Collects ALL problems, not just the first.
 * @template {z.ZodType} S
 * @param {S} schema
 * @param {Record<string, string | undefined>} env
 * @returns {z.infer<S>}
 */
export function parseConfig(schema, env) {
  const result = schema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new ConfigError(`Invalid environment configuration:\n${details}`);
  }
  return result.data;
}

/**
 * Load `.env` from the current working directory (if present) into process.env, then validate.
 * Existing process.env values are never overridden, so real deployment env always wins.
 * @template {z.ZodType} S
 * @param {S} schema
 * @returns {z.infer<S>}
 */
export function loadConfig(schema) {
  loadDotenv({ quiet: true });
  return parseConfig(schema, process.env);
}

/**
 * Hide credentials before logging a connection URL.
 * @param {string} raw
 * @returns {string}
 */
export function redactUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return '[invalid url]';
  }
}
