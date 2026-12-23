import { baseEnvSchema, positiveInt } from '@flowforge/shared';
import type { z } from 'zod';

export const workerConfigSchema = baseEnvSchema
  .extend({
    /** Max jobs this process runs at the same time (pull-based backpressure). */
    WORKER_CONCURRENCY: positiveInt.max(1000).default(10),
    /** How long a claimed job is "ours" before the reaper may hand it to someone else. */
    WORKER_LEASE_TTL_MS: positiveInt.min(1000).default(30_000),
    /** How often we renew the lease while a job runs. */
    WORKER_HEARTBEAT_INTERVAL_MS: positiveInt.min(100).default(5_000),
  })
  .superRefine((cfg, ctx) => {
    // Cross-field rule: we must get at least 2 heartbeats in per lease, otherwise ONE slow
    // heartbeat (GC pause, network blip) lets the lease expire while the job is healthy.
    if (cfg.WORKER_HEARTBEAT_INTERVAL_MS * 2 > cfg.WORKER_LEASE_TTL_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['WORKER_HEARTBEAT_INTERVAL_MS'],
        message: `must be at most half of WORKER_LEASE_TTL_MS (${cfg.WORKER_LEASE_TTL_MS}ms)`,
      });
    }
  });

export type WorkerConfig = z.infer<typeof workerConfigSchema>;
