import { Router } from 'express';
import { NotFoundError } from '../errors.js';
import { requireApiKey } from '../middleware/auth.js';
import { parseWithSchema } from '../middleware/validate.js';
import { cancelJob, createJob, getJobById, listJobs, requeueDeadJob } from './repository.js';
import {
  createJobBodySchema,
  idempotencyKeySchema,
  jobIdParamSchema,
  listJobsQuerySchema,
} from './schemas.js';

/**
 * Create the `/jobs` router.
 * @param {{ db: import('@flowforge/shared').DbPool, queue?: import('@flowforge/shared').RedisQueue, rateLimiter?: import('@flowforge/shared').TokenBucketRateLimiter, metrics?: ReturnType<import('@flowforge/shared').createMetrics> }} deps
 * @returns {import('express').Router}
 */
export function createJobsRouter({ db, queue, rateLimiter, metrics }) {
  const router = Router();

  router.post('/', requireApiKey(db, 'jobs:write', rateLimiter), async (req, res) => {
    const input = parseWithSchema(createJobBodySchema, req.body, 'Invalid job payload');
    const rawIdemKey = req.headers['idempotency-key'];
    const idempotencyKey =
      rawIdemKey !== undefined ? parseWithSchema(idempotencyKeySchema, rawIdemKey, 'Invalid Idempotency-Key') : undefined;

    const correlationId = typeof req.id === 'string' ? req.id : undefined;

    const { job, deduplicated } = await createJob(db, {
      tenantId: req.auth.tenantId,
      input,
      idempotencyKey,
      correlationId,
    });

    if (!deduplicated && metrics) {
      metrics.jobsEnqueued.inc({ queue: job.queue, priority: job.priority });
    }

    req.log.info(
      { job_id: job.id, correlation_id: correlationId, tenant_id: req.auth.tenantId, queue: job.queue, type: job.type, deduplicated },
      deduplicated ? 'job deduplicated by idempotency key' : 'job created',
    );

    res.status(deduplicated ? 200 : 202).json({ job, deduplicated });
  });

  router.get('/', requireApiKey(db, 'jobs:read', rateLimiter), async (req, res) => {
    const query = parseWithSchema(listJobsQuerySchema, req.query, 'Invalid query parameters');
    const result = await listJobs(db, { tenantId: req.auth.tenantId, query });
    res.json(result);
  });

  router.get('/:id', requireApiKey(db, 'jobs:read', rateLimiter), async (req, res) => {
    const { id } = parseWithSchema(jobIdParamSchema, req.params, 'Invalid job id');
    const result = await getJobById(db, { tenantId: req.auth.tenantId, jobId: id });
    if (!result) throw new NotFoundError('JOB_NOT_FOUND', `Job ${id} not found`);
    res.json(result);
  });

  router.post('/:id/cancel', requireApiKey(db, 'jobs:write', rateLimiter), async (req, res) => {
    const { id } = parseWithSchema(jobIdParamSchema, req.params, 'Invalid job id');
    const { job, outcome } = await cancelJob(db, { tenantId: req.auth.tenantId, jobId: id });

    req.log.info({ job_id: job.id, tenant_id: req.auth.tenantId, outcome }, 'job cancellation processed');

    res.status(outcome === 'cancel_requested' ? 202 : 200).json({ job, outcome });
  });

  router.post('/:id/requeue', requireApiKey(db, 'jobs:write', rateLimiter), async (req, res) => {
    const { id } = parseWithSchema(jobIdParamSchema, req.params, 'Invalid job id');
    const job = await requeueDeadJob(db, { tenantId: req.auth.tenantId, jobId: id });
    if (queue) {
      await queue.removeDlq(id).catch((err) => req.log.warn({ err, job_id: id }, 'failed to remove job from Redis DLQ'));
    }
    req.log.info({ job_id: job.id, tenant_id: req.auth.tenantId, replay_count: job.replay_count }, 'dead job requeued');
    res.status(202).json({ job });
  });

  return router;
}
