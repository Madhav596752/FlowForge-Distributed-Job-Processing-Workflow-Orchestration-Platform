-- 0006_audit_logs_and_quotas.sql
-- Adds per-tenant queued-job & rate-limit quotas and an immutable audit log for security events.

ALTER TABLE tenants
  ADD COLUMN max_queued_jobs          integer NOT NULL DEFAULT 10000,
  ADD COLUMN rate_limit_capacity      integer,
  ADD COLUMN rate_limit_refill_per_sec numeric(10, 2),
  ADD CONSTRAINT tenants_max_queued_jobs_positive CHECK (max_queued_jobs > 0),
  ADD CONSTRAINT tenants_rate_limit_capacity_positive CHECK (
    rate_limit_capacity IS NULL OR rate_limit_capacity > 0
  ),
  ADD CONSTRAINT tenants_rate_limit_refill_positive CHECK (
    rate_limit_refill_per_sec IS NULL OR rate_limit_refill_per_sec > 0
  );

CREATE TABLE audit_logs (
  id                bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id         uuid        NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  actor_api_key_id  uuid        REFERENCES api_keys (id) ON DELETE SET NULL,
  action            text        NOT NULL,
  target_id         uuid,
  metadata          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  ip_address        text,
  request_id        text,
  created_at        timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT audit_logs_action_valid CHECK (
    action IN ('API_KEY_CREATED', 'API_KEY_REVOKED', 'QUOTA_EXCEEDED')
  ),
  CONSTRAINT audit_logs_metadata_is_object CHECK (jsonb_typeof(metadata) = 'object')
);

-- INDEX: GET /audit-logs (tenant security audit trail, newest first)
CREATE INDEX audit_logs_tenant_created_idx ON audit_logs (tenant_id, created_at DESC, id DESC);
