-- 0007_job_correlation_id.sql
-- Stores the originating x-request-id / trace correlation ID on each job so logs across
-- API, OutboxRelay, Worker, Scheduler, and Reaper can be stitched together for one request.

ALTER TABLE jobs
  ADD COLUMN correlation_id text;
