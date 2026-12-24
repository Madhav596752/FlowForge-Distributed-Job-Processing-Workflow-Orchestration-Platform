import { useQuery } from '@tanstack/react-query';
import { Cpu, KeyRound, RefreshCw } from 'lucide-react';
import { Link } from 'react-router-dom';
import { EmptyState } from '../components/EmptyState.jsx';
import { ErrorState } from '../components/ErrorState.jsx';
import { Skeleton } from '../components/Skeleton.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';
import { Button } from '../components/ui/button.jsx';
import { Card, CardContent, CardHeader } from '../components/ui/card.jsx';
import { useTenant } from '../context/TenantContext.jsx';
import { apiFetch } from '../lib/api-client.js';

export function WorkersPage() {
  const { activeProfile } = useTenant();
  const hasKey = Boolean(activeProfile.apiKey);

  const workersQuery = useQuery({
    queryKey: ['workers-list', activeProfile.id],
    queryFn: () => apiFetch('/workers', { apiKey: activeProfile.apiKey }),
    enabled: hasKey,
    refetchInterval: 3_000,
    retry: false,
  });

  if (!hasKey) {
    return (
      <Card>
        <EmptyState icon={KeyRound} title="No API key selected" description="Connect a tenant API key in the top bar." />
      </Card>
    );
  }

  const workers = workersQuery.data?.workers ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Workers</h2>
          <p className="text-xs text-[var(--text-secondary)]">
            Live worker pool heartbeats from Redis and currently executing jobs.
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={() => workersQuery.refetch()}>
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh
        </Button>
      </div>

      {workersQuery.isError ? (
        <ErrorState error={workersQuery.error} onRetry={() => workersQuery.refetch()} />
      ) : workersQuery.isPending ? (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      ) : workers.length === 0 ? (
        <Card>
          <EmptyState
            icon={Cpu}
            title="No active workers"
            description="Start a worker with `npm run dev:worker` to see live heartbeats and slot utilization."
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {workers.map((w) => {
            const pct = w.concurrency > 0 ? Math.min(100, Math.round((w.activeJobs / w.concurrency) * 100)) : 0;
            return (
              <Card key={w.workerId}>
                <CardHeader>
                  <div className="flex items-center gap-2 min-w-0">
                    <Cpu className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
                    <span className="truncate font-mono text-xs font-semibold">{w.workerId}</span>
                  </div>
                  <StatusBadge status={w.alive ? 'RUNNING' : 'DEAD_LETTER'} />
                </CardHeader>
                <CardContent className="space-y-3 text-xs">
                  <div>
                    <div className="flex justify-between font-mono text-[11px] text-[var(--text-secondary)]">
                      <span>
                        Slots: {w.activeJobs}/{w.concurrency}
                      </span>
                      <span>{w.updatedAt ? `hb ${new Date(w.updatedAt).toLocaleTimeString()}` : 'expired'}</span>
                    </div>
                    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-muted)]">
                      <div className="h-full bg-indigo-500 transition-all" style={{ width: `${pct}%` }} />
                    </div>
                  </div>

                  {w.currentJobs?.length > 0 ? (
                    <div className="space-y-1 border-t border-[var(--border-subtle)] pt-2">
                      <p className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
                        Current Jobs
                      </p>
                      {w.currentJobs.map((j) => (
                        <Link
                          key={j.id}
                          to={`/jobs/${j.id}`}
                          className="flex items-center justify-between rounded px-2 py-1 font-mono text-[11px] hover:bg-[var(--bg-muted)]"
                        >
                          <span>{j.type}</span>
                          <span className="text-[var(--text-secondary)]">{j.id.slice(0, 8)}…</span>
                        </Link>
                      ))}
                    </div>
                  ) : (
                    <p className="text-[11px] text-[var(--text-secondary)]">Idle — polling ready queues</p>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
