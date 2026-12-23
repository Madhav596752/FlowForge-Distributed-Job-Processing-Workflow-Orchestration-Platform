-- 0003_jobs.sql
-- The source of truth for every job. Redis only ever holds job IDs that point back here.

CREATE TABLE jobs (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid        NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  queue            text        NOT NULL,
  type             text        NOT NULL,
  payload          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  priority         text        NOT NULL DEFAULT 'normal',
  status           text        NOT NULL DEFAULT 'PENDING',

  -- Client-supplied key: retrying POST /jobs with the same key returns the SAME job.
  idempotency_key  text,

  -- Retry bookkeeping
  attempts         integer     NOT NULL DEFAULT 0,
  max_attempts     integer     NOT NULL DEFAULT 5,
  timeout_ms       integer     NOT NULL DEFAULT 30000,
  -- Earliest time the job may run (now for immediate jobs, future for delayed jobs / retry backoff).
  run_at           timestamptz NOT NULL DEFAULT now(),

  -- Lease / fencing. lease_version is incremented on EVERY claim and never reset, so a
  -- zombie worker's "UPDATE ... WHERE lease_version = <old>" matches 0 rows.
  lease_version    integer     NOT NULL DEFAULT 0,
  locked_by        text,
  lease_expires_at timestamptz,
  cancel_requested boolean     NOT NULL DEFAULT false,

  result           jsonb,
  last_error       text,

  -- Set when the job was created by a schedule. ON DELETE SET NULL keeps job history
  -- even after the schedule is deleted.
  schedule_id      uuid        REFERENCES schedules (id) ON DELETE SET NULL,
  scheduled_for    timestamptz,
  replay_count     integer     NOT NULL DEFAULT 0,

  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  started_at       timestamptz,
  finished_at      timestamptz,

  CONSTRAINT jobs_status_valid CHECK (
    status IN ('PENDING', 'QUEUED', 'RUNNING', 'RETRY_WAIT', 'COMPLETED', 'DEAD_LETTER', 'CANCELLED')
  ),
  CONSTRAINT jobs_priority_valid CHECK (priority IN ('high', 'normal', 'low')),
  CONSTRAINT jobs_queue_format CHECK (queue ~ '^[a-z0-9][a-z0-9_.-]{0,63}$'),
  CONSTRAINT jobs_type_format CHECK (type ~ '^[a-z0-9][a-z0-9_.-]{0,127}$'),
  CONSTRAINT jobs_payload_is_object CHECK (jsonb_typeof(payload) = 'object'),
  CONSTRAINT jobs_idempotency_key_length CHECK (
    idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 255
  ),
  CONSTRAINT jobs_attempts_non_negative CHECK (attempts >= 0),
  CONSTRAINT jobs_max_attempts_range CHECK (max_attempts BETWEEN 1 AND 100),
  CONSTRAINT jobs_timeout_range CHECK (timeout_ms BETWEEN 100 AND 3600000),
  CONSTRAINT jobs_lease_version_non_negative CHECK (lease_version >= 0),
  CONSTRAINT jobs_replay_count_non_negative CHECK (replay_count >= 0),
  -- Invariant: a RUNNING job always has an owner and a lease deadline (the reaper depends on it).
  CONSTRAINT jobs_running_has_lease CHECK (
    status <> 'RUNNING' OR (locked_by IS NOT NULL AND lease_expires_at IS NOT NULL)
  ),
  -- Invariant: finished_at is set exactly when the job is in a terminal state.
  CONSTRAINT jobs_finished_at_iff_terminal CHECK (
    (status IN ('COMPLETED', 'DEAD_LETTER', 'CANCELLED')) = (finished_at IS NOT NULL)
  ),
  CONSTRAINT jobs_schedule_has_scheduled_for CHECK (schedule_id IS NULL OR scheduled_for IS NOT NULL)
);

-- INDEX (PRIMARY KEY): SELECT * FROM jobs WHERE id = $1
--   GET /jobs/:id, and every worker state update (UPDATE jobs ... WHERE id = $1 AND lease_version = $2).

-- INDEX 1: idempotent job creation
--   INSERT INTO jobs (...) VALUES (...)
--   ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;
--   SELECT * FROM jobs WHERE tenant_id = $1 AND idempotency_key = $2;
-- UNIQUE makes duplicates IMPOSSIBLE (not just unlikely) even when two retries of the same
-- request hit two different API replicas at the same millisecond.
-- Scoped per tenant: tenant A's key "order-42" must not collide with tenant B's "order-42".
-- Partial: most jobs have no key; NULL rows are left out, keeping the index small.
CREATE UNIQUE INDEX jobs_tenant_idempotency_key
  ON jobs (tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- INDEX 2: exactly one job per schedule occurrence (multi-scheduler safety net)
--   INSERT INTO jobs (..., schedule_id, scheduled_for) VALUES (...)
--   ON CONFLICT (schedule_id, scheduled_for) WHERE schedule_id IS NOT NULL DO NOTHING;
-- Also serves the "run history" tab of a schedule:
--   SELECT ... FROM jobs WHERE schedule_id = $1 ORDER BY scheduled_for DESC LIMIT 20;
-- and lets ON DELETE SET NULL (from schedules) find affected jobs without a full scan.
CREATE UNIQUE INDEX jobs_schedule_occurrence_key
  ON jobs (schedule_id, scheduled_for)
  WHERE schedule_id IS NOT NULL;

-- INDEX 3: dashboard "all jobs", newest first, keyset pagination
--   SELECT ... FROM jobs WHERE tenant_id = $1
--     AND (created_at, id) < ($2, $3)          -- cursor from the previous page
--   ORDER BY created_at DESC, id DESC LIMIT 50;
-- `id` is a tie-breaker so two jobs created in the same microsecond are never skipped/duplicated
-- between pages. Leading tenant_id also covers the FK from tenants.
CREATE INDEX jobs_tenant_created_idx ON jobs (tenant_id, created_at DESC, id DESC);

-- INDEX 4: dashboard filtered by status ("show me my DEAD_LETTER jobs")
--   SELECT ... FROM jobs WHERE tenant_id = $1 AND status = $2
--   ORDER BY created_at DESC, id DESC LIMIT 50;
-- Also answers per-tenant concurrency checks:
--   SELECT count(*) FROM jobs WHERE tenant_id = $1 AND status = 'RUNNING';
-- Index 3 alone would have to walk ALL of a tenant's jobs and discard non-matching statuses.
CREATE INDEX jobs_tenant_status_created_idx ON jobs (tenant_id, status, created_at DESC, id DESC);

-- INDEX 5: reconciler — jobs that should be in Redis but might not be (e.g. after Redis FLUSHALL),
-- and retry promotion:
--   SELECT id FROM jobs WHERE status = 'RETRY_WAIT' AND run_at <= now() ORDER BY run_at LIMIT 500;
--   SELECT id FROM jobs WHERE status = 'QUEUED'     AND run_at <= now() ORDER BY run_at LIMIT 500;
-- Partial: COMPLETED jobs (the vast majority over time) are excluded, so the index stays tiny
-- even when the table has 100M finished jobs.
CREATE INDEX jobs_runnable_idx
  ON jobs (status, run_at)
  WHERE status IN ('PENDING', 'QUEUED', 'RETRY_WAIT');

-- INDEX 6: reaper — find jobs whose worker died (lease ran out)
--   SELECT id, lease_version FROM jobs
--   WHERE status = 'RUNNING' AND lease_expires_at < now()
--   ORDER BY lease_expires_at LIMIT 100;
-- Only RUNNING rows are indexed (= at most "number of worker slots" rows), so this is cheap
-- to run every few seconds.
CREATE INDEX jobs_running_lease_idx
  ON jobs (lease_expires_at)
  WHERE status = 'RUNNING';

CREATE TRIGGER jobs_set_updated_at
  BEFORE UPDATE ON jobs
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
