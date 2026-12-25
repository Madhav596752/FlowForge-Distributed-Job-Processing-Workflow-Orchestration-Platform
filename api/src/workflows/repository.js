import {
  DagCycleError,
  DagValidationError,
  validateWorkflowDag,
  withTransaction,
} from '@flowforge/shared';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../errors.js';

/** @typedef {import('@flowforge/shared').DbPool} DbPool */

/**
 * Create a workflow DAG, its jobs, dependencies, and root outbox events in one Postgres transaction.
 * @param {DbPool} db
 * @param {{
 *   tenantId: string,
 *   input: import('zod').z.infer<typeof import('./schemas.js').createWorkflowBodySchema>,
 *   correlationId?: string,
 * }} params
 */
export async function createWorkflow(db, { tenantId, input, correlationId }) {
  let topoOrder;
  try {
    topoOrder = validateWorkflowDag(input.steps);
  } catch (err) {
    if (err instanceof DagCycleError || err instanceof DagValidationError) {
      throw new ValidationError(err.message, { code: err.code, cycle: err.cycle ?? undefined });
    }
    throw err;
  }

  const stepByKey = new Map(input.steps.map((s) => [s.key, s]));

  return withTransaction(db, async (client) => {
    // Enforce per-tenant active job quota
    const { rows: quotaRows } = await client.query(
      `SELECT t.max_queued_jobs,
              (SELECT count(*)::int FROM jobs WHERE tenant_id = $1 AND status IN ('PENDING', 'QUEUED', 'RUNNING', 'RETRY_WAIT')) AS active_count
       FROM tenants t
       WHERE t.id = $1`,
      [tenantId],
    );
    const quota = quotaRows[0];
    if (quota && quota.active_count + input.steps.length > quota.max_queued_jobs) {
      throw new AppError(
        429,
        'TENANT_QUOTA_EXCEEDED',
        `Tenant active job quota exceeded (${quota.active_count} + ${input.steps.length} > ${quota.max_queued_jobs})`,
      );
    }

    const { rows: wfRows } = await client.query(
      `INSERT INTO workflows (tenant_id, name, status)
       VALUES ($1, $2, 'RUNNING')
       RETURNING *`,
      [tenantId, input.name],
    );
    const workflow = wfRows[0];

    /** @type {Map<string, any>} */
    const jobByKey = new Map();
    const jobs = [];

    for (const key of topoOrder) {
      const step = stepByKey.get(key);
      const hasParents = step.depends_on.length > 0;
      const { rows: jobRows } = await client.query(
        `INSERT INTO jobs (
           tenant_id, queue, type, payload, priority, max_attempts, run_at,
           correlation_id, workflow_id, workflow_step_key, waiting_for_parents
         )
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, COALESCE($7, now()), $8, $9, $10, $11)
         RETURNING *`,
        [
          tenantId,
          step.queue,
          step.type,
          JSON.stringify(step.payload),
          step.priority,
          step.max_attempts,
          step.run_at ?? null,
          correlationId ?? null,
          workflow.id,
          step.key,
          hasParents,
        ],
      );
      const job = jobRows[0];
      jobByKey.set(key, job);
      jobs.push(job);

      if (!hasParents) {
        await client.query(`INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`, [
          job.id,
        ]);
      }
    }

    const edges = [];
    for (const key of topoOrder) {
      const step = stepByKey.get(key);
      const childJob = jobByKey.get(key);
      for (const parentKey of step.depends_on) {
        const parentJob = jobByKey.get(parentKey);
        await client.query(
          `INSERT INTO job_dependencies (parent_job_id, child_job_id) VALUES ($1, $2)`,
          [parentJob.id, childJob.id],
        );
        edges.push({
          parent_job_id: parentJob.id,
          child_job_id: childJob.id,
          parent_key: parentKey,
          child_key: key,
        });
      }
    }

    return { workflow, jobs, edges };
  });
}

/**
 * List workflows for a tenant with aggregated step counts.
 * @param {DbPool} db
 * @param {{ tenantId: string, limit?: number }} params
 */
export async function listWorkflows(db, { tenantId, limit = 30 }) {
  const { rows } = await db.query(
    `SELECT w.*,
            count(j.id)::int AS total_steps,
            count(j.id) FILTER (WHERE j.status = 'COMPLETED')::int AS completed_steps,
            count(j.id) FILTER (WHERE j.status = 'RUNNING')::int AS running_steps,
            count(j.id) FILTER (WHERE j.status IN ('DEAD_LETTER', 'CANCELLED'))::int AS failed_steps
     FROM workflows w
     LEFT JOIN jobs j ON j.workflow_id = w.id
     WHERE w.tenant_id = $1
     GROUP BY w.id
     ORDER BY w.created_at DESC
     LIMIT $2`,
    [tenantId, limit],
  );
  return rows;
}

/**
 * Get a single workflow with its nodes (jobs) and directed dependency edges.
 * @param {DbPool} db
 * @param {{ tenantId: string, workflowId: string }} params
 */
export async function getWorkflowById(db, { tenantId, workflowId }) {
  const { rows: wfRows } = await db.query(
    `SELECT * FROM workflows WHERE id = $1 AND tenant_id = $2`,
    [workflowId, tenantId],
  );
  if (wfRows.length === 0) {
    throw new NotFoundError('WORKFLOW_NOT_FOUND', `Workflow ${workflowId} not found`);
  }

  const { rows: nodes } = await db.query(
    `SELECT id, workflow_step_key AS step_key, type, queue, priority, status,
            waiting_for_parents, attempts, max_attempts, last_error,
            created_at, started_at, finished_at
     FROM jobs
     WHERE workflow_id = $1 AND tenant_id = $2
     ORDER BY created_at ASC, workflow_step_key ASC`,
    [workflowId, tenantId],
  );

  const { rows: edges } = await db.query(
    `SELECT d.parent_job_id, d.child_job_id,
            p.workflow_step_key AS parent_key,
            c.workflow_step_key AS child_key
     FROM job_dependencies d
     JOIN jobs p ON p.id = d.parent_job_id
     JOIN jobs c ON c.id = d.child_job_id
     WHERE p.workflow_id = $1 AND c.workflow_id = $1
     ORDER BY p.workflow_step_key ASC, c.workflow_step_key ASC`,
    [workflowId],
  );

  return { workflow: wfRows[0], nodes, edges };
}

/**
 * Cancel a workflow and all of its non-terminal jobs.
 * @param {DbPool} db
 * @param {{ tenantId: string, workflowId: string }} params
 */
export async function cancelWorkflow(db, { tenantId, workflowId }) {
  return withTransaction(db, async (client) => {
    const { rows: wfRows } = await client.query(
      `SELECT * FROM workflows WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
      [workflowId, tenantId],
    );
    const wf = wfRows[0];
    if (!wf) {
      throw new NotFoundError('WORKFLOW_NOT_FOUND', `Workflow ${workflowId} not found`);
    }
    if (wf.status !== 'RUNNING') {
      throw new ConflictError('WORKFLOW_ALREADY_TERMINAL', `Workflow is already ${wf.status}`);
    }

    await client.query(
      `UPDATE jobs
       SET cancel_requested = true,
           waiting_for_parents = false,
           status = CASE WHEN status IN ('PENDING', 'QUEUED', 'RETRY_WAIT') THEN 'CANCELLED' ELSE status END,
           finished_at = CASE WHEN status IN ('PENDING', 'QUEUED', 'RETRY_WAIT') THEN now() ELSE finished_at END
       WHERE workflow_id = $1 AND status IN ('PENDING', 'QUEUED', 'RETRY_WAIT', 'RUNNING')`,
      [workflowId],
    );

    const { rows: updated } = await client.query(
      `UPDATE workflows
       SET status = 'CANCELLED', finished_at = now()
       WHERE id = $1
       RETURNING *`,
      [workflowId],
    );

    return updated[0];
  });
}
