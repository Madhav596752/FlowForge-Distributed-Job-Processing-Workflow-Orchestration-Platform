import { baseEnvSchema, positiveInt } from '@flowforge/shared';
import type { z } from 'zod';

export const reaperConfigSchema = baseEnvSchema.extend({
  /** How often to scan for expired leases / jobs missing from Redis. */
  REAPER_INTERVAL_MS: positiveInt.min(500).max(300_000).default(5_000),
});

export type ReaperConfig = z.infer<typeof reaperConfigSchema>;
