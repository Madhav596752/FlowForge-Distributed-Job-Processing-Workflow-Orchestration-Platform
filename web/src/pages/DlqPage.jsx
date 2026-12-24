import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Eye, KeyRound, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { EmptyState } from '../components/EmptyState.jsx';
import { ErrorState } from '../components/ErrorState.jsx';
import { TableSkeleton } from '../components/Skeleton.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';
import { Button } from '../components/ui/button.jsx';
import { Card } from '../components/ui/card.jsx';
import { useTenant } from '../context/TenantContext.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { apiFetch } from '../lib/api-client.js';

export function DlqPage() {
  const { activeProfile } = useTenant();
  const { toast } = useToast();
  const hasKey = Boolean(activeProfile.apiKey);
  const queryClient = useQueryClient();
  const [selectedIds, setSelectedIds] = useState(/** @type {string[]} */ ([]));

  const dlqQuery = useQuery({
    queryKey: ['dlq-list', activeProfile.id],
    queryFn: () => apiFetch('/dlq?limit=50', { apiKey: activeProfile.apiKey }),
    enabled: hasKey,
    refetchInterval: 5_000,
    retry: false,
  });

  const requeueOne = useMutation({
    mutationFn: (jobId) => apiFetch(`/dlq/${jobId}/requeue`, { method: 'POST', apiKey: activeProfile.apiKey }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['dlq-list'] });
      void queryClient.invalidateQueries({ queryKey: ['jobs-list'] });
      void queryClient.invalidateQueries({ queryKey: ['overview-stats'] });
      toast({ title: 'Job requeued', description: 'Moved back to queued state.', variant: 'success' });
    },
    onError: (err) => {
      toast({ title: 'Requeue failed', description: err.message, variant: 'error' });
    },
  });

  const bulkRequeue = useMutation({
    mutationFn: (ids) =>
      apiFetch('/jobs/bulk', { method: 'POST', apiKey: activeProfile.apiKey, body: { action: 'retry', ids } }),
    onSuccess: (_data, ids) => {
      setSelectedIds([]);
      void queryClient.invalidateQueries({ queryKey: ['dlq-list'] });
      void queryClient.invalidateQueries({ queryKey: ['jobs-list'] });
      void queryClient.invalidateQueries({ queryKey: ['overview-stats'] });
      toast({ title: `Requeued ${ids.length} job(s)`, variant: 'success' });
    },
    onError: (err) => {
      toast({ title: 'Bulk requeue failed', description: err.message, variant: 'error' });
    },
  });

  if (!hasKey) {
    return (
      <Card>
        <EmptyState icon={KeyRound} title="No API key selected" description="Connect a tenant API key in the top bar." />
      </Card>
    );
  }

  const jobs = dlqQuery.data?.jobs ?? [];
  const allSelected = jobs.length > 0 && jobs.every((j) => selectedIds.includes(j.id));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Dead-Letter Queue</h2>
          <p className="text-xs text-[var(--text-secondary)]">
            Inspect exhausted jobs, view failure reasons, and requeue individually or in bulk.
          </p>
        </div>
        {selectedIds.length > 0 && (
          <Button
            variant="primary"
            size="sm"
            disabled={bulkRequeue.isPending}
            onClick={() => bulkRequeue.mutate(selectedIds)}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Bulk Requeue ({selectedIds.length})
          </Button>
        )}
      </div>

      <Card>
        {dlqQuery.isError ? (
          <div className="p-4">
            <ErrorState error={dlqQuery.error} onRetry={() => dlqQuery.refetch()} />
          </div>
        ) : dlqQuery.isPending ? (
          <TableSkeleton rows={5} cols={5} />
        ) : jobs.length === 0 ? (
          <EmptyState
            title="Dead-letter queue is empty"
            description="Zero failed jobs waiting for replay."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-muted)]/60 text-[11px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
                  <th className="w-9 px-3 py-2.5">
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={() => setSelectedIds(allSelected ? [] : jobs.map((j) => j.id))}
                      aria-label="Select all dead jobs"
                    />
                  </th>
                  <th className="px-3 py-2.5">Job</th>
                  <th className="px-3 py-2.5">Status</th>
                  <th className="px-3 py-2.5">Last Error</th>
                  <th className="px-3 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {jobs.map((job) => (
                  <tr key={job.id} className="hover:bg-[var(--bg-muted)]/40">
                    <td className="px-3 py-2.5">
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(job.id)}
                        onChange={() =>
                          setSelectedIds((prev) =>
                            prev.includes(job.id) ? prev.filter((x) => x !== job.id) : [...prev, job.id],
                          )
                        }
                        aria-label={`Select dead job ${job.id}`}
                      />
                    </td>
                    <td className="px-3 py-2.5">
                      <Link to={`/jobs/${job.id}`} className="font-mono font-medium hover:underline">
                        {job.type}
                      </Link>
                      <div className="font-mono text-[10px] text-[var(--text-secondary)]">
                        {job.id.slice(0, 12)}… • {job.queue} • replays: {job.replay_count}
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      <StatusBadge status={job.status} />
                    </td>
                    <td className="max-w-xs truncate px-3 py-2.5 font-mono text-[11px] text-rose-500">
                      {job.last_error || '-'}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <Link to={`/jobs/${job.id}`}>
                          <Button variant="ghost" size="sm">
                            <Eye className="h-3.5 w-3.5" />
                            Inspect
                          </Button>
                        </Link>
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={requeueOne.isPending}
                          onClick={() => requeueOne.mutate(job.id)}
                        >
                          <RotateCcw className="h-3 w-3" />
                          Retry
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
