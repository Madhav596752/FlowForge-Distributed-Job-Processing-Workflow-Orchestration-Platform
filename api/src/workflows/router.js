import { Router } from 'express';
import { requireApiKey } from '../middleware/auth.js';
import { enforceTenantRateLimit } from '../middleware/rate-limit.js';
import { parseWithSchema } from '../middleware/validate.js';
import {
  cancelWorkflow,
  createWorkflow,
  getWorkflowById,
  listWorkflows,
} from './repository.js';
import { createWorkflowBodySchema, workflowIdParamSchema } from './schemas.js';

/**
 * Create the `/workflows` router for DAG workflows.
 * @param {{ db: import('@flowforge/shared').DbPool, rateLimiter?: import('@flowforge/shared').TokenBucketRateLimiter | null }} deps
 * @returns {import('express').Router}
 */
export function createWorkflowsRouter({ db, rateLimiter = null }) {
  const router = Router();

  router.post('/', requireApiKey(db, 'jobs:write'), async (req, res, next) => {
    try {
      if (rateLimiter) {
        await enforceTenantRateLimit(rateLimiter, req, res, req.auth.tenantId, req.auth.rateLimitOverride);
      }
      const input = parseWithSchema(createWorkflowBodySchema, req.body);
      const result = await createWorkflow(db, {
        tenantId: req.auth.tenantId,
        input,
        correlationId: typeof req.id === 'string' ? req.id : undefined,
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/', requireApiKey(db, 'jobs:read'), async (req, res, next) => {
    try {
      if (rateLimiter) {
        await enforceTenantRateLimit(rateLimiter, req, res, req.auth.tenantId, req.auth.rateLimitOverride);
      }
      const workflows = await listWorkflows(db, { tenantId: req.auth.tenantId });
      res.json({ workflows });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', requireApiKey(db, 'jobs:read'), async (req, res, next) => {
    try {
      if (rateLimiter) {
        await enforceTenantRateLimit(rateLimiter, req, res, req.auth.tenantId, req.auth.rateLimitOverride);
      }
      const { id } = parseWithSchema(workflowIdParamSchema, req.params, 'Invalid workflow ID');
      const detail = await getWorkflowById(db, { tenantId: req.auth.tenantId, workflowId: id });
      res.json(detail);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/cancel', requireApiKey(db, 'jobs:write'), async (req, res, next) => {
    try {
      if (rateLimiter) {
        await enforceTenantRateLimit(rateLimiter, req, res, req.auth.tenantId, req.auth.rateLimitOverride);
      }
      const { id } = parseWithSchema(workflowIdParamSchema, req.params, 'Invalid workflow ID');
      const workflow = await cancelWorkflow(db, { tenantId: req.auth.tenantId, workflowId: id });
      res.json({ workflow });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
