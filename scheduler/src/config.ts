import { baseEnvSchema, positiveInt } from '@flowforge/shared';
import type { z } from 'zod';

export const schedulerConfigSchema = baseEnvSchema.extend({
  /** How often to look for due schedules. Lower = more punctual cron, more DB queries. */
  SCHEDULER_TICK_MS: positiveInt.min(100).max(60_000).default(1_000),
  /** Max schedules claimed per tick (LIMIT in the SKIP LOCKED query). */
  SCHEDULER_BATCH_SIZE: positiveInt.max(1_000).default(50),
});

export type SchedulerConfig = z.infer<typeof schedulerConfigSchema>;
