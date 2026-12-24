import { baseEnvSchema, positiveInt } from '@flowforge/shared';
import { z } from 'zod';

/** @typedef {import('zod').z.infer<typeof schedulerConfigSchema>} SchedulerConfig */

export const schedulerConfigSchema = baseEnvSchema.extend({
  /** How often to look for due schedules. Lower = more punctual cron, more DB queries. */
  SCHEDULER_TICK_MS: positiveInt.min(100).max(60_000).default(1_000),
  /** Max schedules claimed per tick (LIMIT in the SKIP LOCKED query). */
  SCHEDULER_BATCH_SIZE: positiveInt.max(1_000).default(50),
  /** Optional HTTP port for Prometheus /metrics (0 disables). */
  METRICS_PORT: z.coerce.number().int().min(0).max(65_535).default(9102),
});
