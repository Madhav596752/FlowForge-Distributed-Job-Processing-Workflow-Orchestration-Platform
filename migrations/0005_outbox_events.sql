-- 0005_outbox_events.sql
-- Transactional outbox: the API writes the job row AND an outbox row in ONE transaction.
-- A relay later pushes unpublished events into Redis. This removes the dual-write bug
-- ("saved in Postgres, crashed before pushing to Redis" = job silently never runs).

CREATE TABLE outbox_events (
  id               bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id           uuid        NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  event_type       text        NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  published_at     timestamptz,
  publish_attempts integer     NOT NULL DEFAULT 0,
  last_error       text,

  CONSTRAINT outbox_events_event_type_valid CHECK (event_type IN ('JOB_ENQUEUE', 'JOB_RETRY', 'JOB_REPLAY')),
  CONSTRAINT outbox_events_publish_attempts_non_negative CHECK (publish_attempts >= 0)
);

-- INDEX: the relay's hot loop
--   SELECT id, job_id, event_type FROM outbox_events
--   WHERE published_at IS NULL
--   ORDER BY id
--   LIMIT 100
--   FOR UPDATE SKIP LOCKED;
-- Partial: once published, a row leaves the index. The index therefore holds only the
-- backlog (usually ~0 rows) no matter how many millions of events were ever written.
CREATE INDEX outbox_events_unpublished_idx ON outbox_events (id) WHERE published_at IS NULL;

-- INDEX: FK support + debugging
--   SELECT ... FROM outbox_events WHERE job_id = $1;   -- "was this job ever handed to Redis?"
--   DELETE FROM jobs WHERE id = $1;                    -- cascade finds child rows via this index
CREATE INDEX outbox_events_job_id_idx ON outbox_events (job_id);
