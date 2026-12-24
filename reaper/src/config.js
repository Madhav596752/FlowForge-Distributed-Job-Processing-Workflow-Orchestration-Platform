import { baseEnvSchema, positiveInt } from '@flowforge/shared';
import { z } from 'zod';

/** @typedef {import('zod').z.infer<typeof reaperConfigSchema>} ReaperConfig */

export const reaperConfigSchema = baseEnvSchema.extend({
  /** How often to scan for expired leases / jobs missing from Redis. */
  REAPER_INTERVAL_MS: positiveInt.min(100).max(300_000).default(5_000),
  /** Max expired jobs reclaimed per sweep. */
  REAPER_BATCH_SIZE: positiveInt.max(1_000).default(100),
  /** Optional HTTP port for Prometheus /metrics (0 disables). */
  METRICS_PORT: z.coerce.number().int().min(0).max(65_535).default(9103),
});
