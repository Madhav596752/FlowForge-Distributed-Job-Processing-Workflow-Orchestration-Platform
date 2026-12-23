/**
 * Domain constants shared by every service. These MUST stay in sync with the CHECK
 * constraints in /migrations — the database is the final enforcer, these are for TypeScript.
 */

export const JOB_STATUSES = [
  'PENDING',
  'QUEUED',
  'RUNNING',
  'RETRY_WAIT',
  'COMPLETED',
  'DEAD_LETTER',
  'CANCELLED',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const TERMINAL_JOB_STATUSES = ['COMPLETED', 'DEAD_LETTER', 'CANCELLED'] as const satisfies readonly JobStatus[];

export const JOB_PRIORITIES = ['high', 'normal', 'low'] as const;
export type JobPriority = (typeof JOB_PRIORITIES)[number];

export const ATTEMPT_STATUSES = [
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'TIMED_OUT',
  'LEASE_EXPIRED',
  'CANCELLED',
] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];
