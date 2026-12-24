import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownUp,
  ChevronLeft,
  ChevronRight,
  KeyRound,
  Plus,
  RotateCcw,
  Search,
  XCircle,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { EmptyState } from '../components/EmptyState.jsx';
import { ErrorState } from '../components/ErrorState.jsx';
import { TableSkeleton } from '../components/Skeleton.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';
import { Button } from '../components/ui/button.jsx';
import { Card } from '../components/ui/card.jsx';
import { Input } from '../components/ui/input.jsx';
import { useTenant } from '../context/TenantContext.jsx';
import { useJobEvents } from '../hooks/useJobEvents.js';
import { apiFetch } from '../lib/api-client.js';
import { cn } from '../lib/utils.js';

const STATUS_TABS = [
  { key: '', label: 'All' },
  { key: 'PENDING', label: 'Pending' },
  { key: 'QUEUED', label: 'Queued' },
  { key: 'RUNNING', label: 'Running' },
  { key: 'RETRY_WAIT', label: 'Retry Wait' },
  { key: 'COMPLETED', label: 'Succeeded' },
  { key: 'DEAD_LETTER', label: 'Dead' },
  { key: 'CANCELLED', label: 'Cancelled' },
];

export function JobsPage() {
  const { activeProfile } = useTenant();
  const hasKey = Boolean(activeProfile.apiKey);
  const queryClient = useQueryClient();

  useJobEvents({ apiKey: activeProfile.apiKey, profileId: activeProfile.id });

  const [status, setStatus] = useState('');
  const [priority, setPriority] = useState('');
  const [queueFilter, setQueueFilter] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [sortBy, setSortBy] = useState('created_at');
  const [sortDir, setSortDir] = useState('desc');
  const [pageHistory, setPageHistory] = useState([{ cursor: null, offset: undefined }]);
  const [selectedIds, setSelectedIds] = useState(/** @type {string[]} */ ([]));

  // Quick submit job drawer
  const [showSubmit, setShowSubmit] = useState(false);
  const [newType, setNewType] = useState('send_email');
  const [newQueue, setNewQueue] = useState('emails');
  const [newPriority, setNewPriority] = useState('normal');

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchInput.trim()), 250);
    return () => clearTimeout(t);
  }, [searchInput]);

  // Reset pagination & selection when filters/sort change
  useEffect(() => {
    setPageHistory([{ cursor: null, offset: undefined }]);
    setSelectedIds([]);
  }, [status, priority, queueFilter, debouncedSearch, sortBy, sortDir, activeProfile.id]);

  const currentPage = pageHistory[pageHistory.length - 1] ?? { cursor: null, offset: undefined };

  const params = new URLSearchParams({ limit: '15', sort_by: sortBy, sort_dir: sortDir });
  if (status) params.set('status', status);
  if (priority) params.set('priority', priority);
  if (queueFilter.trim()) params.set('queue', queueFilter.trim());
  if (debouncedSearch) params.set('q', debouncedSearch);
  if (currentPage.cursor) params.set('cursor', currentPage.cursor);
  if (currentPage.offset !== undefined) params.set('offset', String(currentPage.offset));

  const jobsQuery = useQuery({
    queryKey: ['jobs-list', activeProfile.id, params.toString()],
    queryFn: () => apiFetch(`/jobs?${params.toString()}`, { apiKey: activeProfile.apiKey }),
    enabled: hasKey,
    retry: false,
  });

  const bulkMutation = useMutation({
    mutationFn: ({ action, ids }) =>
      apiFetch('/jobs/bulk', {
        method: 'POST',
        apiKey: activeProfile.apiKey,
        body: { action, ids },
      }),
    onSuccess: () => {
      setSelectedIds([]);
      void queryClient.invalidateQueries({ queryKey: ['jobs-list'] });
      void queryClient.invalidateQueries({ queryKey: ['overview-stats'] });
    },
  });

  const createMutation = useMutation({
    mutationFn: () =>
      apiFetch('/jobs', {
        method: 'POST',
        apiKey: activeProfile.apiKey,
        body: {
          type: newType,
          queue: newQueue || 'default',
          priority: newPriority,
          payload: { source: 'dashboard', durationMs: 250 },
        },
      }),
    onSuccess: () => {
      setShowSubmit(false);
      void queryClient.invalidateQueries({ queryKey: ['jobs-list'] });
      void queryClient.invalidateQueries({ queryKey: ['overview-stats'] });
    },
  });

  const jobs = jobsQuery.data?.jobs ?? [];
  const pageInfo = jobsQuery.data?.page ?? { has_more: false, next_cursor: null, next_offset: null };

  /** @param {string} col */
  const toggleSort = (col) => {
    if (sortBy === col) setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    else {
      setSortBy(col);
      setSortDir('desc');
    }
  };

  const allSelected = jobs.length > 0 && jobs.every((j) => selectedIds.includes(j.id));
  const toggleSelectAll = () => {
    if (allSelected) setSelectedIds([]);
    else setSelectedIds(jobs.map((j) => j.id));
  };
  /** @param {string} id */
  const toggleOne = (id) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  if (!hasKey) {
    return (
      <Card>
        <EmptyState
          icon={KeyRound}
          title="Connect a tenant API key"
          description="Select or paste your ff_... API key in the top bar to browse, filter, and manage jobs."
        />
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Jobs Explorer</h2>
          <p className="text-xs text-[var(--text-secondary)]">
            Filter, search, sort, and run bulk cancel or DLQ retry actions.
          </p>
        </div>
        <Button variant="primary" size="sm" onClick={() => setShowSubmit((v) => !v)}>
          <Plus className="h-3.5 w-3.5" />
          Submit Job
        </Button>
      </div>

      {/* Quick Submit Job Bar */}
      {showSubmit && (
        <Card className="p-3.5">
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--text-secondary)]">Job Type</label>
              <select
                value={newType}
                onChange={(e) => setNewType(e.target.value)}
                className="h-8 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs"
              >
                <option value="send_email">send_email</option>
                <option value="generate_report">generate_report</option>
                <option value="resize_image">resize_image</option>
              </select>
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--text-secondary)]">Queue</label>
              <Input value={newQueue} onChange={(e) => setNewQueue(e.target.value)} className="w-36" />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--text-secondary)]">Priority</label>
              <select
                value={newPriority}
                onChange={(e) => setNewPriority(e.target.value)}
                className="h-8 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs"
              >
                <option value="high">high</option>
                <option value="normal">normal</option>
                <option value="low">low</option>
              </select>
            </div>
            <Button
              variant="primary"
              size="sm"
              disabled={createMutation.isPending}
              onClick={() => createMutation.mutate()}
            >
              {createMutation.isPending ? 'Submitting…' : 'Enqueue Job'}
            </Button>
          </div>
          {createMutation.isError && (
            <p className="mt-2 text-xs text-rose-500">{createMutation.error.message}</p>
          )}
        </Card>
      )}

      {/* Status Tabs */}
      <div className="flex flex-wrap items-center gap-1 border-b border-[var(--border-subtle)] pb-2">
        {STATUS_TABS.map((tab) => (
          <button
            key={tab.key || 'ALL'}
            type="button"
            onClick={() => setStatus(tab.key)}
            className={cn(
              'rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer',
              status === tab.key
                ? 'bg-[var(--accent)] text-white'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)]',
            )}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Filter & Bulk Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-56">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <Input
              placeholder="Search type, queue, ID..."
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              className="pl-8"
            />
          </div>
          <Input
            placeholder="Queue (e.g. emails)"
            value={queueFilter}
            onChange={(e) => setQueueFilter(e.target.value)}
            className="w-36"
          />
          <select
            value={priority}
            onChange={(e) => setPriority(e.target.value)}
            className="h-8 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs"
          >
            <option value="">All priorities</option>
            <option value="high">High</option>
            <option value="normal">Normal</option>
            <option value="low">Low</option>
          </select>
        </div>

        {selectedIds.length > 0 && (
          <div className="flex items-center gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1">
            <span className="font-mono text-[11px] text-[var(--text-secondary)]">
              {selectedIds.length} selected
            </span>
            <Button
              variant="secondary"
              size="sm"
              disabled={bulkMutation.isPending}
              onClick={() => bulkMutation.mutate({ action: 'retry', ids: selectedIds })}
            >
              <RotateCcw className="h-3 w-3" />
              Retry Dead
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={bulkMutation.isPending}
              onClick={() => bulkMutation.mutate({ action: 'cancel', ids: selectedIds })}
            >
              <XCircle className="h-3 w-3" />
              Cancel
            </Button>
          </div>
        )}
      </div>

      {/* Table Card */}
      <Card>
        {jobsQuery.isError ? (
          <div className="p-4">
            <ErrorState error={jobsQuery.error} onRetry={() => jobsQuery.refetch()} />
          </div>
        ) : jobsQuery.isPending ? (
          <TableSkeleton rows={6} cols={6} />
        ) : jobs.length === 0 ? (
          <EmptyState
            title="No matching jobs"
            description="Try clearing your filters or submit a new job above."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-muted)]/60 text-[11px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
                  <th className="w-9 px-3 py-2.5">
                    <input type="checkbox" checked={allSelected} onChange={toggleSelectAll} aria-label="Select all" />
                  </th>
                  <th className="px-3 py-2.5">Job</th>
                  <th className="px-3 py-2.5">Queue</th>
                  <th className="px-3 py-2.5">
                    <button type="button" onClick={() => toggleSort('priority')} className="inline-flex items-center gap-1 cursor-pointer">
                      Priority <ArrowDownUp className="h-3 w-3" />
                    </button>
                  </th>
                  <th className="px-3 py-2.5">
                    <button type="button" onClick={() => toggleSort('status')} className="inline-flex items-center gap-1 cursor-pointer">
                      Status <ArrowDownUp className="h-3 w-3" />
                    </button>
                  </th>
                  <th className="px-3 py-2.5">
                    <button type="button" onClick={() => toggleSort('attempts')} className="inline-flex items-center gap-1 cursor-pointer">
                      Attempts <ArrowDownUp className="h-3 w-3" />
                    </button>
                  </th>
                  <th className="px-3 py-2.5">
                    <button type="button" onClick={() => toggleSort('created_at')} className="inline-flex items-center gap-1 cursor-pointer">
                      Created <ArrowDownUp className="h-3 w-3" />
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {jobs.map((job) => (
                  <tr key={job.id} className="hover:bg-[var(--bg-muted)]/40">
                    <td className="px-3 py-2.5">
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(job.id)}
                        onChange={() => toggleOne(job.id)}
                        aria-label={`Select job ${job.id}`}
                      />
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="font-mono font-medium">{job.type}</div>
                      <div className="font-mono text-[10px] text-[var(--text-secondary)]">{job.id.slice(0, 12)}…</div>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[var(--text-secondary)]">{job.queue}</td>
                    <td className="px-3 py-2.5 capitalize text-[var(--text-secondary)]">{job.priority}</td>
                    <td className="px-3 py-2.5">
                      <StatusBadge status={job.status} />
                    </td>
                    <td className="px-3 py-2.5 font-mono">
                      {job.attempts}/{job.max_attempts}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-[var(--text-secondary)]">
                      {new Date(job.created_at).toLocaleTimeString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination Footer */}
        {!jobsQuery.isError && jobs.length > 0 && (
          <div className="flex items-center justify-between border-t border-[var(--border-subtle)] px-4 py-2.5 text-xs">
            <span className="font-mono text-[11px] text-[var(--text-secondary)]">
              Page {pageHistory.length} • {jobs.length} rows
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={pageHistory.length <= 1}
                onClick={() => setPageHistory((h) => h.slice(0, -1))}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                Prev
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={!pageInfo.has_more}
                onClick={() =>
                  setPageHistory((h) => [
                    ...h,
                    { cursor: pageInfo.next_cursor ?? null, offset: pageInfo.next_offset ?? undefined },
                  ])
                }
              >
                Next
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
