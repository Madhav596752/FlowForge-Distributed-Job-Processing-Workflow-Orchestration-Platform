import { JOB_PRIORITIES } from '@flowforge/shared';
import { z } from 'zod';

export const workflowStepSchema = z.object({
  key: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9_-]+$/, 'step key must contain only letters, numbers, underscores, and hyphens'),
  type: z.string().trim().min(1).max(128),
  queue: z.string().trim().min(1).max(64).default('default'),
  priority: z.enum(JOB_PRIORITIES).default('normal'),
  max_attempts: z.coerce.number().int().min(1).max(25).default(3),
  run_at: z.coerce.date().optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
  depends_on: z.array(z.string().trim().min(1).max(64)).default([]),
});

export const createWorkflowBodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  steps: z.array(workflowStepSchema).min(1).max(100),
});

export const workflowIdParamSchema = z.object({
  id: z.string().uuid(),
});
