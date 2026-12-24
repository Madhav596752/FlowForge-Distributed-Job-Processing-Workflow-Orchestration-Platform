import { baseEnvSchema, positiveInt } from '@flowforge/shared';
import { z } from 'zod';

/** @typedef {z.infer<typeof apiConfigSchema>} ApiConfig */

export const apiConfigSchema = baseEnvSchema.extend({
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
  API_RATE_LIMIT_CAPACITY: positiveInt.max(10_000).default(60),
  API_RATE_LIMIT_REFILL_PER_SEC: z.coerce.number().positive().max(5_000).default(20),
  API_BODY_LIMIT: z.string().min(1).default('256kb'),
});
