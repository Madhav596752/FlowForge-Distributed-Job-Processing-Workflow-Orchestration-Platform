import { Router } from 'express';
import { requireApiKey } from '../middleware/auth.js';
import { parseWithSchema } from '../middleware/validate.js';
import { listJobs, requeueDeadJob } from './repository.js';
import { jobIdParamSchema, listJobsQuerySchema } from './schemas.js';

/**
 * Create the `/dlq` router for inspecting and replaying dead-letter jobs.
 * @param {{ db: import('@flowforge/shared').DbPool, queue?: import('@flowforge/shared').RedisQueue }} deps
 * @returns {import('express').Router}
 */
export function createDlqRouter({ db, queue, rateLimiter }) {
  const router = Router();

  router.get('/', requireApiKey(db, 'jobs:read', rateLimiter), async (req, res) => {
    const query = parseWithSchema(listJobsQuerySchema, req.query, 'Invalid DLQ query parameters');
    const result = await listJobs(db, {
      tenantId: req.auth.tenantId,
      query: { ...query, status: 'DEAD_LETTER' },
    });
    res.json(result);
  });

  router.post('/:id/requeue', requireApiKey(db, 'jobs:write', rateLimiter), async (req, res) => {
    const { id } = parseWithSchema(jobIdParamSchema, req.params, 'Invalid job id');
    const job = await requeueDeadJob(db, { tenantId: req.auth.tenantId, jobId: id });
    if (queue) {
      await queue.removeDlq(id).catch((err) => req.log.warn({ err, job_id: id }, 'failed to remove job from Redis DLQ'));
    }
    req.log.info({ job_id: job.id, tenant_id: req.auth.tenantId, replay_count: job.replay_count }, 'dead job requeued from DLQ');
    res.status(202).json({ job });
  });

  return router;
}
