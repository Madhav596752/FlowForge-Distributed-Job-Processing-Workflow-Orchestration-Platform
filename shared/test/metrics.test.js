import { describe, expect, it } from 'vitest';
import { createMetrics } from '@flowforge/shared';

describe('createMetrics', () => {
  it('creates an isolated Prometheus registry with all FlowForge metrics', async () => {
    const metrics = createMetrics('unit-test');
    metrics.jobsEnqueued.inc({ queue: 'emails', priority: 'high' });
    metrics.jobsCompleted.inc({ queue: 'emails', type: 'send_email' });
    metrics.jobsFailed.inc({ queue: 'emails', type: 'send_email', error_code: 'SMTP_TIMEOUT' });
    metrics.jobsRetried.inc({ queue: 'emails', type: 'send_email' });
    metrics.jobsDead.inc({ queue: 'emails', type: 'send_email' });
    metrics.jobDurationSeconds.observe({ queue: 'emails', type: 'send_email' }, 0.25);
    metrics.queueDepth.set({ queue: 'emails', status: 'QUEUED' }, 7);
    metrics.activeWorkers.set(3);
    metrics.lockFailures.inc({ source: 'lease_expired' });
    metrics.httpRequests.inc({ method: 'POST', route: '/jobs', status_code: '202' });

    const output = await metrics.register.metrics();
    expect(output).toContain('flowforge_jobs_enqueued_total{');
    expect(output).toContain('flowforge_jobs_completed_total{');
    expect(output).toContain('flowforge_jobs_failed_total{');
    expect(output).toContain('flowforge_jobs_retried_total{');
    expect(output).toContain('flowforge_jobs_dead_letter_total{');
    expect(output).toContain('flowforge_job_duration_seconds_count{');
    expect(output).toContain('flowforge_queue_depth{');
    expect(output).toContain('flowforge_active_workers{service="unit-test"} 3');
    expect(output).toContain('flowforge_lock_failures_total{');
    expect(output).toContain('flowforge_http_requests_total{');
  });
});
