import { baseEnvSchema, positiveInt } from '@flowforge/shared';

/** @typedef {import('zod').z.infer<typeof reaperConfigSchema>} ReaperConfig */

export const reaperConfigSchema = baseEnvSchema.extend({
  /** How often to scan for expired leases / jobs missing from Redis. */
  REAPER_INTERVAL_MS: positiveInt.min(500).max(300_000).default(5_000),
});
