import { describeCron, getNextCronRuns } from '@flowforge/shared';
import { Router } from 'express';
import { z } from 'zod';
import { NotFoundError, ValidationError } from '../errors.js';
import { requireApiKey } from '../middleware/auth.js';
import { parseWithSchema } from '../middleware/validate.js';
import {
  createSchedule,
  deleteSchedule,
  getScheduleById,
  listSchedules,
  runScheduleNow,
  setScheduleEnabled,
  updateSchedule,
} from './repository.js';
import {
  createScheduleBodySchema,
  listSchedulesQuerySchema,
  scheduleIdParamSchema,
  updateScheduleBodySchema,
} from './schemas.js';

/**
 * Create the `/schedules` router.
 * @param {{ db: import('@flowforge/shared').DbPool }} deps
 * @returns {import('express').Router}
 */
const previewScheduleSchema = z.object({
  cron_expr: z.string().trim().min(1).max(128),
  timezone: z.string().trim().min(1).max(64).default('UTC'),
});

export function createSchedulesRouter({ db, rateLimiter }) {
  const router = Router();

  router.post('/preview', requireApiKey(db, 'jobs:read', rateLimiter), (req, res) => {
    const { cron_expr, timezone } = parseWithSchema(previewScheduleSchema, req.body, 'Invalid cron preview payload');
    try {
      const nextRuns = getNextCronRuns({ cronExpr: cron_expr, timezone, count: 5 });
      res.json({
        description: describeCron(cron_expr),
        timezone,
        next_runs: nextRuns.map((d) => d.toISOString()),
      });
    } catch (err) {
      throw new ValidationError(`Invalid cron_expr or timezone: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  router.post('/', requireApiKey(db, 'jobs:write', rateLimiter), async (req, res) => {
    const input = parseWithSchema(createScheduleBodySchema, req.body, 'Invalid schedule payload');
    const schedule = await createSchedule(db, { tenantId: req.auth.tenantId, input });
    req.log.info({ schedule_id: schedule.id, tenant_id: req.auth.tenantId, name: schedule.name }, 'schedule created');
    res.status(201).json({ schedule });
  });

  router.get('/', requireApiKey(db, 'jobs:read', rateLimiter), async (req, res) => {
    const query = parseWithSchema(listSchedulesQuerySchema, req.query, 'Invalid schedule query');
    const schedules = await listSchedules(db, { tenantId: req.auth.tenantId, enabled: query.enabled });
    res.json({ schedules });
  });

  router.get('/:id', requireApiKey(db, 'jobs:read', rateLimiter), async (req, res) => {
    const { id } = parseWithSchema(scheduleIdParamSchema, req.params, 'Invalid schedule id');
    const result = await getScheduleById(db, { tenantId: req.auth.tenantId, scheduleId: id });
    if (!result) throw new NotFoundError('SCHEDULE_NOT_FOUND', `Schedule ${id} not found`);
    res.json(result);
  });

  router.patch('/:id', requireApiKey(db, 'jobs:write', rateLimiter), async (req, res) => {
    const { id } = parseWithSchema(scheduleIdParamSchema, req.params, 'Invalid schedule id');
    const patch = parseWithSchema(updateScheduleBodySchema, req.body, 'Invalid schedule update');
    const schedule = await updateSchedule(db, { tenantId: req.auth.tenantId, scheduleId: id, patch });
    res.json({ schedule });
  });

  router.delete('/:id', requireApiKey(db, 'jobs:write', rateLimiter), async (req, res) => {
    const { id } = parseWithSchema(scheduleIdParamSchema, req.params, 'Invalid schedule id');
    await deleteSchedule(db, { tenantId: req.auth.tenantId, scheduleId: id });
    res.status(204).end();
  });

  router.post('/:id/pause', requireApiKey(db, 'jobs:write', rateLimiter), async (req, res) => {
    const { id } = parseWithSchema(scheduleIdParamSchema, req.params, 'Invalid schedule id');
    const schedule = await setScheduleEnabled(db, { tenantId: req.auth.tenantId, scheduleId: id, enabled: false });
    res.json({ schedule });
  });

  router.post('/:id/resume', requireApiKey(db, 'jobs:write', rateLimiter), async (req, res) => {
    const { id } = parseWithSchema(scheduleIdParamSchema, req.params, 'Invalid schedule id');
    const schedule = await setScheduleEnabled(db, { tenantId: req.auth.tenantId, scheduleId: id, enabled: true });
    res.json({ schedule });
  });

  router.post('/:id/run-now', requireApiKey(db, 'jobs:write', rateLimiter), async (req, res) => {
    const { id } = parseWithSchema(scheduleIdParamSchema, req.params, 'Invalid schedule id');
    const job = await runScheduleNow(db, { tenantId: req.auth.tenantId, scheduleId: id });
    req.log.info({ schedule_id: id, job_id: job.id, tenant_id: req.auth.tenantId }, 'schedule triggered manually');
    res.status(202).json({ job });
  });

  return router;
}
