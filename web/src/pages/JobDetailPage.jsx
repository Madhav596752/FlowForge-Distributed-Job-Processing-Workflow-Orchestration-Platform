import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Clock, RefreshCw, RotateCcw, XCircle } from 'lucide-react';
import { Link, useParams } from 'react-router-dom';
import { EmptyState } from '../components/EmptyState.jsx';
import { ErrorState } from '../components/ErrorState.jsx';
import { Skeleton } from '../components/Skeleton.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';
import { Button } from '../components/ui/button.jsx';
import { Card, CardContent, CardHeader } from '../components/ui/card.jsx';
import { useTenant } from '../context/TenantContext.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { apiFetch } from '../lib/api-client.js';

export function JobDetailPage() {
  const { id } = useParams();
  const { activeProfile } = useTenant();
  const { toast } = useToast();
  const hasKey = Boolean(activeProfile.apiKey);
  const queryClient = useQueryClient();

  const detailQuery = useQuery({
    queryKey: ['job-detail', activeProfile.id, id],
    queryFn: () => apiFetch(`/jobs/${id}`, { apiKey: activeProfile.apiKey }),
    enabled: hasKey && Boolean(id),
    refetchInterval: 3_000,
    retry: false,
  });

  const cancelMutation = useMutation({
    mutationFn: () => apiFetch(`/jobs/${id}/cancel`, { method: 'POST', apiKey: activeProfile.apiKey }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['job-detail', activeProfile.id, id] });
      void queryClient.invalidateQueries({ queryKey: ['jobs-list'] });
      toast({ title: 'Job cancelled', variant: 'info' });
    },
    onError: (err) => toast({ title: 'Cancel failed', description: err.message, variant: 'error' }),
  });

  const retryMutation = useMutation({
    mutationFn: () => apiFetch(`/dlq/${id}/requeue`, { method: 'POST', apiKey: activeProfile.apiKey }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['job-detail', activeProfile.id, id] });
      void queryClient.invalidateQueries({ queryKey: ['jobs-list'] });
      toast({ title: 'Job requeued', variant: 'success' });
    },
    onError: (err) => toast({ title: 'Retry failed', description: err.message, variant: 'error' }),
  });

  if (!hasKey) {
    return <EmptyState title="No API key selected" description="Select an API key in the top bar." />;
  }

  if (detailQuery.isError) {
    return <ErrorState error={detailQuery.error} onRetry={() => detailQuery.refetch()} />;
  }

  if (detailQuery.isPending) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-56 w-full" />
      </div>
    );
  }

  const { job, attempts = [] } = detailQuery.data;
  const isTerminal = ['COMPLETED', 'DEAD_LETTER', 'CANCELLED'].includes(job.status);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Link to="/jobs">
            <Button variant="ghost" size="sm">
              <ArrowLeft className="h-3.5 w-3.5" />
              Jobs
            </Button>
          </Link>
          <div>
            <div className="flex items-center gap-2.5">
              <h2 className="font-mono text-base font-semibold">{job.type}</h2>
              <StatusBadge status={job.status} />
            </div>
            <p className="font-mono text-[11px] text-[var(--text-secondary)]">{job.id}</p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => detailQuery.refetch()}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
          {job.status === 'DEAD_LETTER' && (
            <Button
              variant="primary"
              size="sm"
              disabled={retryMutation.isPending}
              onClick={() => retryMutation.mutate()}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {retryMutation.isPending ? 'Requeueing…' : 'Retry / Requeue'}
            </Button>
          )}
          {!isTerminal && (
            <Button
              variant="destructive"
              size="sm"
              disabled={cancelMutation.isPending}
              onClick={() => cancelMutation.mutate()}
            >
              <XCircle className="h-3.5 w-3.5" />
              {cancelMutation.isPending ? 'Cancelling…' : 'Cancel Job'}
            </Button>
          )}
        </div>
      </div>

      {/* Metadata Grid */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {[
          { label: 'Queue', value: job.queue },
          { label: 'Priority', value: job.priority },
          { label: 'Attempts', value: `${job.attempts} / ${job.max_attempts}` },
          { label: 'Lease Version', value: `v${job.lease_version}` },
        ].map((item) => (
          <Card key={item.label}>
            <CardContent className="p-3">
              <p className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
                {item.label}
              </p>
              <p className="mt-1 font-mono text-sm font-semibold">{item.value}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      {job.last_error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/5 px-4 py-3 font-mono text-xs text-rose-500">
          {job.last_error}
        </div>
      )}

      {/* Payload & Result Viewers */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <span className="text-xs font-semibold">Payload</span>
          </CardHeader>
          <CardContent>
            <pre className="max-h-60 overflow-auto rounded-md bg-[var(--bg-muted)] p-3 font-mono text-[11px]">
              {JSON.stringify(job.payload ?? {}, null, 2)}
            </pre>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <span className="text-xs font-semibold">Result</span>
          </CardHeader>
          <CardContent>
            <pre className="max-h-60 overflow-auto rounded-md bg-[var(--bg-muted)] p-3 font-mono text-[11px]">
              {job.result ? JSON.stringify(job.result, null, 2) : '// No result yet'}
            </pre>
          </CardContent>
        </Card>
      </div>

      {/* Attempt Timeline */}
      <Card>
        <CardHeader>
          <span className="flex items-center gap-2 text-xs font-semibold">
            <Clock className="h-3.5 w-3.5 text-indigo-500" />
            Attempt Timeline ({attempts.length})
          </span>
        </CardHeader>
        {attempts.length === 0 ? (
          <EmptyState
            title="No execution attempts yet"
            description="Attempts will appear here as soon as a worker claims this job."
          />
        ) : (
          <div className="divide-y divide-[var(--border-subtle)]">
            {attempts.map((a) => (
              <div key={a.id} className="space-y-1.5 px-4 py-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span className="font-mono font-semibold">Attempt #{a.attempt_number}</span>
                    <span className="rounded bg-[var(--bg-muted)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                      lease v{a.lease_version}
                    </span>
                    <StatusBadge status={a.status} />
                  </div>
                  <div className="flex items-center gap-3 font-mono text-[11px] text-[var(--text-secondary)]">
                    <span>worker: {a.worker_id}</span>
                    <span>{a.duration_ms !== null ? `${a.duration_ms}ms` : 'running'}</span>
                  </div>
                </div>
                {a.error_message && (
                  <p className="rounded bg-rose-500/10 px-2.5 py-1.5 font-mono text-[11px] text-rose-500">
                    {a.error_code ? `[${a.error_code}] ` : ''}
                    {a.error_message}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
