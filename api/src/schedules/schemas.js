import { JOB_PRIORITIES } from '@flowforge/shared';
import { z } from 'zod';

const QUEUE_NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const JOB_TYPE_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,127}$/;

export const MISFIRE_POLICIES = ['skip', 'run_once'];

export const createScheduleBodySchema = z.object({
  name: z.string().trim().min(1).max(128),
  queue: z.string().regex(QUEUE_NAME_PATTERN, 'invalid queue name').default('default'),
  job_type: z.string().regex(JOB_TYPE_PATTERN, 'invalid job type'),
  payload: z.record(z.string(), z.unknown()).default({}),
  priority: z.enum(JOB_PRIORITIES).default('normal'),
  max_attempts: z.coerce.number().int().min(1).max(100).default(5),
  timeout_ms: z.coerce.number().int().min(100).max(3_600_000).default(30_000),
  cron_expr: z.string().trim().min(1).max(128),
  timezone: z.string().trim().min(1).max(64).default('UTC'),
  misfire_policy: z.enum(MISFIRE_POLICIES).default('run_once'),
  enabled: z.boolean().default(true),
});

export const updateScheduleBodySchema = z
  .object({
    name: z.string().trim().min(1).max(128).optional(),
    queue: z.string().regex(QUEUE_NAME_PATTERN, 'invalid queue name').optional(),
    job_type: z.string().regex(JOB_TYPE_PATTERN, 'invalid job type').optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
    priority: z.enum(JOB_PRIORITIES).optional(),
    max_attempts: z.coerce.number().int().min(1).max(100).optional(),
    timeout_ms: z.coerce.number().int().min(100).max(3_600_000).optional(),
    cron_expr: z.string().trim().min(1).max(128).optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    misfire_policy: z.enum(MISFIRE_POLICIES).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'at least one field must be provided' });

export const scheduleIdParamSchema = z.object({
  id: z.uuid('invalid schedule id'),
});

export const listSchedulesQuerySchema = z.object({
  enabled: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
});
