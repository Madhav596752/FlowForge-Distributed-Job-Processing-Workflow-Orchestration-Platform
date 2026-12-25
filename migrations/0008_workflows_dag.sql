CREATE TABLE workflows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'RUNNING'
    CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);

CREATE INDEX idx_workflows_tenant_created
  ON workflows (tenant_id, created_at DESC);

ALTER TABLE jobs
  ADD COLUMN workflow_id UUID REFERENCES workflows(id) ON DELETE CASCADE,
  ADD COLUMN workflow_step_key TEXT,
  ADD COLUMN waiting_for_parents BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX idx_jobs_workflow_step_key
  ON jobs (workflow_id, workflow_step_key)
  WHERE workflow_id IS NOT NULL;

CREATE INDEX idx_jobs_workflow_id
  ON jobs (workflow_id)
  WHERE workflow_id IS NOT NULL;

CREATE TABLE job_dependencies (
  parent_job_id UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  child_job_id UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  PRIMARY KEY (parent_job_id, child_job_id),
  CHECK (parent_job_id <> child_job_id)
);

CREATE INDEX idx_job_dependencies_child
  ON job_dependencies (child_job_id);
