-- 0004_job_attempts.sql
-- Immutable history: ONE row per execution try. `jobs` says "where is the job now",
-- `job_attempts` says "what happened every time we tried" (debugging, SLAs, flaky handler detection).

-- bigint identity instead of uuid: attempts are high-volume, never exposed for guessing, and
-- sequential ids append to the right edge of the B-tree (random UUIDs scatter writes across pages).
CREATE TABLE job_attempts (
  id             bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id         uuid        NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  -- Human-friendly counter ("attempt 3 of 5"). Resets when a dead job is replayed.
  attempt_number integer     NOT NULL,
  -- Fencing token of the claim that produced this attempt. Never resets -> unique per job.
  lease_version  integer     NOT NULL,
  worker_id      text        NOT NULL,
  status         text        NOT NULL DEFAULT 'RUNNING',
  error_code     text,
  error_message  text,
  error_stack    text,
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  -- Measured by the worker with a monotonic clock (performance.now()), not by subtracting
  -- wall-clock timestamps which can jump (NTP adjustments).
  duration_ms    integer,

  -- (job_id, lease_version), NOT (job_id, attempt_number): attempt_number restarts at 1 on replay,
  -- lease_version never does.
  CONSTRAINT job_attempts_job_lease_key UNIQUE (job_id, lease_version),
  CONSTRAINT job_attempts_status_valid CHECK (
    status IN ('RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'LEASE_EXPIRED', 'CANCELLED')
  ),
  CONSTRAINT job_attempts_attempt_number_positive CHECK (attempt_number >= 1),
  CONSTRAINT job_attempts_lease_version_positive CHECK (lease_version >= 1),
  CONSTRAINT job_attempts_finished_iff_not_running CHECK ((status = 'RUNNING') = (finished_at IS NULL)),
  CONSTRAINT job_attempts_duration_iff_finished CHECK ((finished_at IS NULL) = (duration_ms IS NULL)),
  CONSTRAINT job_attempts_duration_non_negative CHECK (duration_ms IS NULL OR duration_ms >= 0),
  CONSTRAINT job_attempts_finished_after_started CHECK (finished_at IS NULL OR finished_at >= started_at),
  CONSTRAINT job_attempts_no_error_on_success CHECK (
    status NOT IN ('RUNNING', 'SUCCEEDED')
    OR (error_code IS NULL AND error_message IS NULL AND error_stack IS NULL)
  )
);

-- INDEX (via UNIQUE job_attempts_job_lease_key):
--   SELECT ... FROM job_attempts WHERE job_id = $1 ORDER BY lease_version;      -- attempts timeline in UI
--   UPDATE job_attempts SET status = 'FAILED', ... WHERE job_id = $1 AND lease_version = $2;  -- worker finishing
-- job_id is the leading column, so it also covers the FK: deleting a job finds its attempts fast.
-- (Postgres does NOT auto-create indexes on foreign-key columns — forgetting this is a classic
--  cause of slow deletes and lock pile-ups.)

-- INDEX: invariant "a job has at most ONE running attempt at a time".
-- When a new worker claims a job whose previous worker died, the claim transaction must first
-- close the stale attempt:
--   UPDATE job_attempts SET status = 'LEASE_EXPIRED', ... WHERE job_id = $1 AND status = 'RUNNING';
-- If code ever forgets that step, this index turns a silent data bug into a loud error.
CREATE UNIQUE INDEX job_attempts_one_running_per_job
  ON job_attempts (job_id)
  WHERE status = 'RUNNING';
