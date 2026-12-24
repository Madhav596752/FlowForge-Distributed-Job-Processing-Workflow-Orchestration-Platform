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
 * Compute the next `count` UTC Dates for a cron expression in a timezone.
 * @param {{ cronExpr: string, timezone?: string, count?: number, fromDate?: Date }} params
 * @returns {Date[]}
 */
export function getNextCronRuns({ cronExpr, timezone = 'UTC', count = 5, fromDate = new Date() }) {
  const expr = CronExpressionParser.parse(cronExpr, { currentDate: fromDate, tz: timezone });
  /** @type {Date[]} */
  const runs = [];
  for (let i = 0; i < count; i += 1) {
    runs.push(expr.next().toDate());
  }
  return runs;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Produce a human-readable summary for common 5-field cron expressions.
 * @param {string} cronExpr
 * @returns {string}
 */
export function describeCron(cronExpr) {
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) return `Cron: ${cronExpr}`;
  const [min, hour, dom, mon, dow] = parts;

  if (min === '*' && hour === '*' && dom === '*' && mon === '*' && dow === '*') return 'Every minute';
  if (min?.startsWith('*/') && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `Every ${min.slice(2)} minutes`;
  }
  if (/^\d+$/.test(min ?? '') && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `Every hour at :${min.padStart(2, '0')}`;
  }
  if (/^\d+$/.test(min ?? '') && /^\d+$/.test(hour ?? '') && dom === '*' && mon === '*') {
    const timeStr = `${hour.padStart(2, '0')}:${min.padStart(2, '0')}`;
    if (dow === '*') return `Every day at ${timeStr}`;
    const dowNum = Number(dow);
    if (/^[0-6]$/.test(dow ?? '') && WEEKDAYS[dowNum]) {
      return `Every ${WEEKDAYS[dowNum]} at ${timeStr}`;
    }
    if (dow === '1-5') return `Every weekday (Mon–Fri) at ${timeStr}`;
  }
  return `Custom schedule (${cronExpr})`;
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
