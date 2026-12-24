import { CronExpressionParser } from 'cron-parser';

/**
 * Compute the next UTC Date for a cron expression evaluated in a specific IANA timezone.
 * @param {{ cronExpr: string, timezone?: string, fromDate?: Date }} params
 * @returns {Date}
 */
export function computeNextRun({ cronExpr, timezone = 'UTC', fromDate = new Date() }) {
  const expr = CronExpressionParser.parse(cronExpr, {
    currentDate: fromDate,
    tz: timezone,
  });
  return expr.next().toDate();
}

/**
 * Validate cron expression and IANA timezone. Throws an Error with a clear message if invalid.
 * @param {string} cronExpr
 * @param {string} timezone
 * @returns {Date} Next run date from now.
 */
export function validateCronSchedule(cronExpr, timezone) {
  return computeNextRun({ cronExpr, timezone, fromDate: new Date() });
}

/**
 * Decide whether a due schedule should fire and what its next `next_run_at` should be,
 * handling missed runs after downtime according to `misfirePolicy` (`skip` | `run_once`).
 * @param {{
 *   cronExpr: string,
 *   timezone: string,
 *   misfirePolicy: 'skip' | 'run_once',
 *   scheduledFor: Date,
 *   now?: Date,
 * }} params
 * @returns {{ shouldFire: boolean, nextRunAt: Date, missed: boolean }}
 */
export function planScheduleTick({ cronExpr, timezone, misfirePolicy, scheduledFor, now = new Date() }) {
  const nextAfterScheduled = computeNextRun({ cronExpr, timezone, fromDate: scheduledFor });

  // On-time: no intermediate occurrence has passed between scheduledFor and now.
  if (nextAfterScheduled.getTime() > now.getTime()) {
    return { shouldFire: true, nextRunAt: nextAfterScheduled, missed: false };
  }

  // Misfire: at least one newer scheduled slot already elapsed while scheduler was down.
  const nextFuture = computeNextRun({ cronExpr, timezone, fromDate: now });
  if (misfirePolicy === 'skip') {
    return { shouldFire: false, nextRunAt: nextFuture, missed: true };
  }
  return { shouldFire: true, nextRunAt: nextFuture, missed: true };
}
