import { baseEnvSchema, booleanFromEnv, positiveInt } from '@flowforge/shared';
import { z } from 'zod';

/** @typedef {z.infer<typeof workerConfigSchema>} WorkerConfig */

export const workerConfigSchema = baseEnvSchema
  .extend({
    /** Max jobs this process runs at the same time (pull-based backpressure). */
    WORKER_CONCURRENCY: positiveInt.max(1000).default(10),
    /** How long a claimed job is "ours" before the reaper may hand it to someone else. */
    WORKER_LEASE_TTL_MS: positiveInt.min(1000).default(30_000),
    /** How often we renew the lease while a job runs. */
    WORKER_HEARTBEAT_INTERVAL_MS: positiveInt.min(100).default(5_000),
    /** Comma-separated queue names this worker polls. */
    WORKER_QUEUES: z
      .string()
      .default('default,emails,reports,billing,images')
      .transform((s) =>
        s
          .split(',')
          .map((q) => q.trim())
          .filter(Boolean),
      )
      .refine((arr) => arr.length > 0, { message: 'must include at least one queue' }),
    /** Sleep duration when all queues are empty. */
    WORKER_POLL_INTERVAL_MS: positiveInt.min(20).max(10_000).default(200),
    /** Default simulated duration for built-in sample handlers (ms). */
    WORKER_HANDLER_DURATION_MS: z.coerce.number().int().min(0).max(60_000).default(150),
    /** Default simulated failure rate (0.0 to 1.0) for built-in sample handlers. */
    WORKER_HANDLER_FAILURE_RATE: z.coerce.number().min(0).max(1).default(0),
    /** Base delay (ms) for exponential retry backoff. */
    WORKER_RETRY_BASE_MS: positiveInt.max(300_000).default(1_000),
    /** Maximum delay cap (ms) for exponential retry backoff. */
    WORKER_RETRY_MAX_MS: positiveInt.max(3_600_000).default(60_000),
    /** Apply full jitter to retry delays to avoid thundering herds. */
    WORKER_RETRY_JITTER: booleanFromEnv.default(true),
    /** Optional HTTP port for Prometheus /metrics (0 disables). */
    METRICS_PORT: z.coerce.number().int().min(0).max(65_535).default(9101),
    /** Shared HMAC-SHA256 secret used by the `http_webhook` handler. */
    WEBHOOK_SECRET: z.string().default(''),
    /** Comma-separated allowlist of permitted webhook hostnames. */
    ALLOWED_WEBHOOK_HOSTS: z
      .string()
      .default('')
      .transform((s) =>
        s
          .split(',')
          .map((h) => h.trim().toLowerCase())
          .filter(Boolean),
      ),
    /** Allow localhost / private IP targets for webhooks in non-production environments. */
    DEV_ALLOW_PRIVATE_URLS: booleanFromEnv.default(false),
    /** Timeout (ms) for outgoing `http_webhook` requests. */
    WEBHOOK_TIMEOUT_MS: positiveInt.max(120_000).default(30_000),
    /** Optional per-job-type cluster-wide concurrency limits, e.g. "generate_report=2,resize_image=4". */
    WORKER_TYPE_CONCURRENCY: z
      .string()
      .default('')
      .transform((raw) => {
        /** @type {Record<string, number>} */
        const map = {};
        for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
          const [type, limitStr] = entry.split('=').map((s) => s.trim());
          const limit = Number(limitStr);
          if (!type || !Number.isInteger(limit) || limit <= 0) {
            throw new Error(`invalid entry "${entry}" (expected type=positiveInt)`);
          }
          map[type] = limit;
        }
        return map;
      }),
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
