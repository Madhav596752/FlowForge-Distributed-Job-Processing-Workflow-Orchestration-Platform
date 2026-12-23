-- 0002_schedules.sql
-- Recurring job definitions ("run report.daily every day at 07:00 Asia/Kolkata").
-- The scheduler turns a due schedule into a normal row in `jobs`.

CREATE TABLE schedules (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid        NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name           text        NOT NULL,
  -- Template for the jobs this schedule creates:
  queue          text        NOT NULL,
  job_type       text        NOT NULL,
  payload        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  priority       text        NOT NULL DEFAULT 'normal',
  max_attempts   integer     NOT NULL DEFAULT 5,
  timeout_ms     integer     NOT NULL DEFAULT 30000,
  -- When to run. cron_expr is evaluated in `timezone`; all stored times are UTC timestamptz.
  -- (Timezone names are validated in the app: a CHECK cannot query pg_timezone_names.)
  cron_expr      text        NOT NULL,
  timezone       text        NOT NULL DEFAULT 'UTC',
  -- What to do if the scheduler was down and missed runs: 'skip' them, or 'run_once' to catch up with ONE run.
  misfire_policy text        NOT NULL DEFAULT 'run_once',
  enabled        boolean     NOT NULL DEFAULT true,
  next_run_at    timestamptz NOT NULL,
  last_run_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT schedules_tenant_name_key UNIQUE (tenant_id, name),
  CONSTRAINT schedules_name_not_blank CHECK (length(btrim(name)) > 0),
  -- queue names end up inside Redis keys (ff:queue:ready:<queue>:...): forbid ':' '{' '}' spaces etc.
  CONSTRAINT schedules_queue_format CHECK (queue ~ '^[a-z0-9][a-z0-9_.-]{0,63}$'),
  CONSTRAINT schedules_job_type_format CHECK (job_type ~ '^[a-z0-9][a-z0-9_.-]{0,127}$'),
  CONSTRAINT schedules_payload_is_object CHECK (jsonb_typeof(payload) = 'object'),
  CONSTRAINT schedules_priority_valid CHECK (priority IN ('high', 'normal', 'low')),
  CONSTRAINT schedules_max_attempts_range CHECK (max_attempts BETWEEN 1 AND 100),
  CONSTRAINT schedules_timeout_range CHECK (timeout_ms BETWEEN 100 AND 3600000),
  CONSTRAINT schedules_cron_not_blank CHECK (length(btrim(cron_expr)) > 0),
  CONSTRAINT schedules_misfire_policy_valid CHECK (misfire_policy IN ('skip', 'run_once'))
);
-- INDEX (via UNIQUE schedules_tenant_name_key):
--   SELECT ... FROM schedules WHERE tenant_id = $1 ORDER BY name      (dashboard list)
--   SELECT ... FROM schedules WHERE tenant_id = $1 AND name = $2      (upsert / lookup by name)
--   tenant_id is the leading column, so this also serves the FK cascade from tenants.

-- INDEX: the scheduler's hot loop, run every tick by every scheduler replica:
--   SELECT ... FROM schedules
--   WHERE enabled AND next_run_at <= now()
--   ORDER BY next_run_at
--   LIMIT 50
--   FOR UPDATE SKIP LOCKED;
-- Partial (WHERE enabled): disabled schedules are never in the index, so it stays small.
-- Ordered by next_run_at: Postgres reads the most overdue rows first and stops after 50 —
-- no sorting of the whole table.
CREATE INDEX schedules_due_idx ON schedules (next_run_at) WHERE enabled;

CREATE TRIGGER schedules_set_updated_at
  BEFORE UPDATE ON schedules
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
