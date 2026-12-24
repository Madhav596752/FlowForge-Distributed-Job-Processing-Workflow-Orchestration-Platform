import { JOB_PRIORITIES, JOB_STATUSES } from '@flowforge/shared';
import { z } from 'zod';
import { ValidationError } from '../errors.js';

const QUEUE_NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const JOB_TYPE_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,127}$/;

export const createJobBodySchema = z.object({
  queue: z.string().regex(QUEUE_NAME_PATTERN, 'invalid queue name').default('default'),
  type: z.string().regex(JOB_TYPE_PATTERN, 'invalid job type'),
  payload: z.record(z.string(), z.unknown()).default({}),
  priority: z.enum(JOB_PRIORITIES).default('normal'),
  max_attempts: z.coerce.number().int().min(1).max(100).default(5),
  timeout_ms: z.coerce.number().int().min(100).max(3_600_000).default(30_000),
  run_at: z.iso.datetime({ offset: true }).optional(),
});

export const idempotencyKeySchema = z.string().trim().min(1).max(255);

export const jobIdParamSchema = z.object({
  id: z.uuid('invalid job id'),
});

export const JOB_SORT_COLUMNS = ['created_at', 'status', 'priority', 'attempts'];
export const SORT_DIRS = ['asc', 'desc'];

export const listJobsQuerySchema = z.object({
  status: z.enum(JOB_STATUSES).optional(),
  queue: z.string().regex(QUEUE_NAME_PATTERN, 'invalid queue filter').optional(),
  type: z.string().regex(JOB_TYPE_PATTERN, 'invalid type filter').optional(),
  priority: z.enum(JOB_PRIORITIES).optional(),
  q: z.string().trim().min(1).max(128).optional(),
  sort_by: z.enum(JOB_SORT_COLUMNS).default('created_at'),
  sort_dir: z.enum(SORT_DIRS).default('desc'),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(10_000).optional(),
  cursor: z.string().min(1).max(512).optional(),
});

export const bulkJobsBodySchema = z.object({
  action: z.enum(['cancel', 'retry']),
  ids: z.array(z.uuid()).min(1).max(100),
});

export const demoLoadBodySchema = z.object({
  count: z.coerce.number().int().min(1).max(1000).default(100),
  failure_rate: z.coerce.number().min(0).max(1).default(0.05),
});

const cursorPayloadSchema = z.object({
  created_at: z.iso.datetime({ offset: true }),
  id: z.uuid(),
});

/**
 * Encode a keyset pagination cursor as base64url JSON.
 * @param {Date | string} createdAt
 * @param {string} id
 * @returns {string}
 */
export function encodeCursor(createdAt, id) {
  const iso = createdAt instanceof Date ? createdAt.toISOString() : new Date(createdAt).toISOString();
  return Buffer.from(JSON.stringify({ created_at: iso, id }), 'utf8').toString('base64url');
}

/**
 * Decode and validate an opaque keyset pagination cursor.
 * @param {string} raw
 * @returns {{ created_at: string, id: string }}
 */
export function decodeCursor(raw) {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const result = cursorPayloadSchema.safeParse(parsed);
    if (!result.success) throw new Error('invalid cursor shape');
    return result.data;
  } catch {
    throw new ValidationError('Invalid pagination cursor');
  }
}
