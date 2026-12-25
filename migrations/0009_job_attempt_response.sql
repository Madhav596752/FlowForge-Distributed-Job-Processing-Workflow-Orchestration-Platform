-- 0009_job_attempt_response.sql
-- Stores a trimmed handler response (e.g. webhook HTTP status + first 1 KB of body) per attempt.
ALTER TABLE job_attempts
  ADD COLUMN response jsonb;
