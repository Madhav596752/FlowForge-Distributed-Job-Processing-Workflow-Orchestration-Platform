/**
 * DAG workflow validation (cycle detection) and transactional parent->child advancement.
 */

export class DagCycleError extends Error {
  /**
   * @param {string} message
   * @param {string[]} [cycle]
   */
  constructor(message, cycle = []) {
    super(message);
    this.name = 'DagCycleError';
    this.code = 'DAG_CYCLE_DETECTED';
    this.cycle = cycle;
  }
}

export class DagValidationError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   */
  constructor(message, code = 'DAG_VALIDATION_ERROR') {
    super(message);
    this.name = 'DagValidationError';
    this.code = code;
  }
}

/**
 * Validate a workflow's step definitions:
 * - Unique step keys
 * - All `depends_on` references exist
 * - No cycles (via 3-color DFS)
 * Returns topological order of step keys.
 *
 * @param {Array<{ key: string, depends_on?: string[] }>} steps
 * @returns {string[]} topological order
 */
export function validateWorkflowDag(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new DagValidationError('Workflow must contain at least one step');
  }

  /** @type {Map<string, string[]>} */
  const depsByKey = new Map();
  for (const step of steps) {
    if (!step.key || typeof step.key !== 'string') {
      throw new DagValidationError('Every workflow step must have a non-empty string key');
    }
    if (depsByKey.has(step.key)) {
      throw new DagValidationError(`Duplicate workflow step key: "${step.key}"`, 'DUPLICATE_STEP_KEY');
    }
    depsByKey.set(step.key, Array.isArray(step.depends_on) ? [...new Set(step.depends_on)] : []);
  }

  // Build parent -> children adjacency list and verify all referenced parents exist
  /** @type {Map<string, string[]>} */
  const childrenByKey = new Map();
  for (const key of depsByKey.keys()) childrenByKey.set(key, []);

  for (const [childKey, parents] of depsByKey.entries()) {
    for (const parentKey of parents) {
      if (!depsByKey.has(parentKey)) {
        throw new DagValidationError(
          `Step "${childKey}" depends on unknown step "${parentKey}"`,
          'UNKNOWN_DEPENDENCY',
        );
      }
      if (parentKey === childKey) {
        throw new DagCycleError(`Self-dependency cycle detected on step "${childKey}"`, [childKey, childKey]);
      }
      childrenByKey.get(parentKey).push(childKey);
    }
  }

  // 3-color DFS: 0 = unvisited, 1 = visiting (on stack), 2 = visited
  /** @type {Map<string, number>} */
  const state = new Map();
  /** @type {string[]} */
  const stack = [];
  /** @type {string[]} */
  const postOrder = [];

  /** @param {string} node */
  function dfs(node) {
    state.set(node, 1);
    stack.push(node);

    for (const next of childrenByKey.get(node) ?? []) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) {
        const idx = stack.indexOf(next);
        const cycle = [...stack.slice(idx), next];
        throw new DagCycleError(`Cycle detected in workflow DAG: ${cycle.join(' -> ')}`, cycle);
      }
      if (nextState === 0) {
        dfs(next);
      }
    }

    stack.pop();
    state.set(node, 2);
    postOrder.push(node);
  }

  for (const key of depsByKey.keys()) {
    if ((state.get(key) ?? 0) === 0) {
      dfs(key);
    }
  }

  return postOrder.reverse();
}

/**
 * Advance or cancel dependent DAG jobs inside the caller's Postgres transaction
 * right after a job reaches a terminal state (`COMPLETED`, `DEAD_LETTER`, or `CANCELLED`).
 *
 * @param {import('pg').PoolClient} client
 * @param {{ jobId: string, outcome: 'COMPLETED' | 'DEAD_LETTER' | 'CANCELLED' }} params
 * @returns {Promise<{ unlockedChildren: string[], cancelledDescendants: string[] }>}
 */
export async function advanceWorkflowOnParentOutcome(client, { jobId, outcome }) {
  /** @type {string[]} */
  const unlockedChildren = [];
  /** @type {string[]} */
  const cancelledDescendants = [];

  const { rows: selfRows } = await client.query(
    `SELECT id, workflow_id FROM jobs WHERE id = $1`,
    [jobId],
  );
  const workflowId = selfRows[0]?.workflow_id ?? null;

  if (outcome === 'COMPLETED') {
    const { rows: childIdRows } = await client.query(
      `SELECT child_job_id FROM job_dependencies WHERE parent_job_id = $1 ORDER BY child_job_id ASC`,
      [jobId],
    );

    if (childIdRows.length > 0) {
      const childIds = childIdRows.map((r) => r.child_job_id);
      // Lock candidate children in deterministic order to serialize concurrent parent completions
      const { rows: lockedChildren } = await client.query(
        `SELECT id, status, waiting_for_parents
         FROM jobs
         WHERE id = ANY($1::uuid[])
         ORDER BY id ASC
         FOR UPDATE`,
        [childIds],
      );

      for (const child of lockedChildren) {
        if (!child.waiting_for_parents || child.status !== 'PENDING') continue;

        const { rows: blockingRows } = await client.query(
          `SELECT 1
           FROM job_dependencies d
           JOIN jobs p ON p.id = d.parent_job_id
           WHERE d.child_job_id = $1
             AND p.status <> 'COMPLETED'
           LIMIT 1`,
          [child.id],
        );

        if (blockingRows.length === 0) {
          await client.query(`UPDATE jobs SET waiting_for_parents = false WHERE id = $1`, [child.id]);
          await client.query(
            `INSERT INTO outbox_events (job_id, event_type) VALUES ($1, 'JOB_ENQUEUE')`,
            [child.id],
          );
          unlockedChildren.push(child.id);
        }
      }
    }

    if (workflowId) {
      await client.query(
        `UPDATE workflows w
         SET status = 'COMPLETED', finished_at = now()
         WHERE w.id = $1
           AND w.status = 'RUNNING'
           AND NOT EXISTS (
             SELECT 1 FROM jobs j WHERE j.workflow_id = w.id AND j.status <> 'COMPLETED'
           )`,
        [workflowId],
      );
    }

    return { unlockedChildren, cancelledDescendants };
  }

  // Parent failed permanently (DEAD_LETTER) or was CANCELLED -> cancel all non-terminal descendants
  const { rows: descRows } = await client.query(
    `WITH RECURSIVE descendants AS (
       SELECT child_job_id AS id
       FROM job_dependencies
       WHERE parent_job_id = $1
       UNION
       SELECT d.child_job_id AS id
       FROM job_dependencies d
       JOIN descendants anc ON anc.id = d.parent_job_id
     )
     SELECT id FROM descendants ORDER BY id ASC`,
    [jobId],
  );

  if (descRows.length > 0) {
    const descIds = descRows.map((r) => r.id);
    const reason =
      outcome === 'DEAD_LETTER'
        ? `Cancelled because parent job ${jobId} moved to DEAD_LETTER`
        : `Cancelled because parent job ${jobId} was cancelled`;

    const { rows: cancelledRows } = await client.query(
      `UPDATE jobs
       SET status = 'CANCELLED',
           waiting_for_parents = false,
           cancel_requested = true,
           finished_at = now(),
           last_error = COALESCE(last_error, $2)
       WHERE id = ANY($1::uuid[])
         AND status IN ('PENDING', 'QUEUED', 'RETRY_WAIT')
       RETURNING id`,
      [descIds, reason],
    );
    for (const r of cancelledRows) cancelledDescendants.push(r.id);
  }

  if (workflowId) {
    const nextWfStatus = outcome === 'DEAD_LETTER' ? 'FAILED' : 'CANCELLED';
    await client.query(
      `UPDATE workflows
       SET status = $2, finished_at = COALESCE(finished_at, now())
       WHERE id = $1 AND status = 'RUNNING'`,
      [workflowId, nextWfStatus],
    );
  }

  return { unlockedChildren, cancelledDescendants };
}
