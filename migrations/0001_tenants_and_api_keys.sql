-- 0001_tenants_and_api_keys.sql
-- Multi-tenancy foundation: every job, schedule and API key belongs to exactly one tenant.

-- Shared trigger function: keeps updated_at honest even if application code forgets it.
CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TABLE tenants (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                text        NOT NULL,
  name                text        NOT NULL,
  status              text        NOT NULL DEFAULT 'active',
  -- Fairness knob for later: one noisy tenant must not occupy every worker slot.
  max_concurrent_jobs integer     NOT NULL DEFAULT 50,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT tenants_slug_key UNIQUE (slug),
  CONSTRAINT tenants_slug_format CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  CONSTRAINT tenants_name_not_blank CHECK (length(btrim(name)) > 0),
  CONSTRAINT tenants_status_valid CHECK (status IN ('active', 'suspended')),
  CONSTRAINT tenants_max_concurrent_jobs_positive CHECK (max_concurrent_jobs > 0)
);
-- INDEX (via UNIQUE tenants_slug_key): SELECT * FROM tenants WHERE slug = $1
--   Dashboard URLs and admin tools look tenants up by human-readable slug.

CREATE TRIGGER tenants_set_updated_at
  BEFORE UPDATE ON tenants
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();


-- API keys look like:  ff_<prefix>_<secret>
--   key_prefix : short, NOT secret, unique -> used to FIND the row (and shown in the UI).
--   key_hash   : SHA-256 of the full key   -> used to VERIFY it. The raw key is never stored.
-- SHA-256 (fast) instead of bcrypt (slow) is fine here because keys are 32+ random bytes:
-- brute-forcing that keyspace is impossible, unlike a human password.
CREATE TABLE api_keys (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid        NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name         text        NOT NULL,
  key_prefix   text        NOT NULL,
  key_hash     bytea       NOT NULL,
  scopes       text[]      NOT NULL DEFAULT ARRAY['jobs:read', 'jobs:write'],
  last_used_at timestamptz,
  expires_at   timestamptz,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT api_keys_key_prefix_key UNIQUE (key_prefix),
  CONSTRAINT api_keys_key_prefix_format CHECK (key_prefix ~ '^[a-z0-9]{8,16}$'),
  CONSTRAINT api_keys_key_hash_sha256 CHECK (octet_length(key_hash) = 32),
  CONSTRAINT api_keys_name_not_blank CHECK (length(btrim(name)) > 0),
  CONSTRAINT api_keys_scopes_not_empty CHECK (cardinality(scopes) > 0)
);
-- INDEX (via UNIQUE api_keys_key_prefix_key): runs on EVERY authenticated API request
--   SELECT tenant_id, key_hash, scopes, expires_at, revoked_at FROM api_keys WHERE key_prefix = $1
--   Without it every request would scan the whole table.

-- INDEX: "API keys" settings page + FK support
--   SELECT ... FROM api_keys WHERE tenant_id = $1 ORDER BY created_at DESC
--   Also lets ON DELETE CASCADE from tenants find child rows without a full scan.
CREATE INDEX api_keys_tenant_created_idx ON api_keys (tenant_id, created_at DESC);
