import { baseEnvSchema } from '@flowforge/shared';
import { z } from 'zod';

export const apiConfigSchema = baseEnvSchema.extend({
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
});

export type ApiConfig = z.infer<typeof apiConfigSchema>;
