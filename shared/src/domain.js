/**
 * Domain constants shared by every service. These MUST stay in sync with the CHECK
 * constraints in /migrations — the database is the final enforcer, these are for runtime code.
 */

export const JOB_STATUSES = [
  'PENDING',
  'QUEUED',
  'RUNNING',
  'RETRY_WAIT',
  'COMPLETED',
  'DEAD_LETTER',
  'CANCELLED',
];

/** @typedef {JOB_STATUSES[number]} JobStatus */

export const TERMINAL_JOB_STATUSES = ['COMPLETED', 'DEAD_LETTER', 'CANCELLED'];

export const JOB_PRIORITIES = ['high', 'normal', 'low'];

/** @typedef {JOB_PRIORITIES[number]} JobPriority */

export const ATTEMPT_STATUSES = [
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'TIMED_OUT',
  'LEASE_EXPIRED',
  'CANCELLED',
];

/** @typedef {ATTEMPT_STATUSES[number]} AttemptStatus */
