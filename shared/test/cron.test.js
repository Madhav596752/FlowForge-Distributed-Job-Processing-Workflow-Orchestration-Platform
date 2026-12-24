import { describe, expect, it } from 'vitest';
import { computeNextRun, planScheduleTick, validateCronSchedule } from '@flowforge/shared';

describe('cron helpers', () => {
  it('computes UTC next run respecting IANA timezones', () => {
    // 07:00 Asia/Kolkata (UTC+05:30) == 01:30 UTC
    const next = computeNextRun({
      cronExpr: '0 7 * * *',
      timezone: 'Asia/Kolkata',
      fromDate: new Date('2026-12-24T00:00:00Z'),
    });
    expect(next.toISOString()).toBe('2026-12-24T01:30:00.000Z');
  });

  it('rejects invalid cron expressions and invalid timezones', () => {
    expect(() => validateCronSchedule('not a cron', 'UTC')).toThrow();
    expect(() => validateCronSchedule('* * * * *', 'Mars/Olympus_Mons')).toThrow();
  });

  it('handles on-time vs missed runs according to misfire_policy', () => {
    const now = new Date('2026-12-24T10:15:00Z');

    // On-time: scheduled for 10:00, hourly cron -> next is 11:00 (> now)
    expect(
      planScheduleTick({
        cronExpr: '0 * * * *',
        timezone: 'UTC',
        misfirePolicy: 'skip',
        scheduledFor: new Date('2026-12-24T10:00:00Z'),
        now,
      }),
    ).toEqual({
      shouldFire: true,
      nextRunAt: new Date('2026-12-24T11:00:00Z'),
      missed: false,
    });

    // Missed 3 hours (scheduled 07:00, now 10:15) with 'skip' -> do NOT fire, jump to 11:00
    expect(
      planScheduleTick({
        cronExpr: '0 * * * *',
        timezone: 'UTC',
        misfirePolicy: 'skip',
        scheduledFor: new Date('2026-12-24T07:00:00Z'),
        now,
      }),
    ).toEqual({
      shouldFire: false,
      nextRunAt: new Date('2026-12-24T11:00:00Z'),
      missed: true,
    });

    // Missed 3 hours with 'run_once' -> fire ONCE, jump to 11:00
    expect(
      planScheduleTick({
        cronExpr: '0 * * * *',
        timezone: 'UTC',
        misfirePolicy: 'run_once',
        scheduledFor: new Date('2026-12-24T07:00:00Z'),
        now,
      }),
    ).toEqual({
      shouldFire: true,
      nextRunAt: new Date('2026-12-24T11:00:00Z'),
      missed: true,
    });
  });
});
