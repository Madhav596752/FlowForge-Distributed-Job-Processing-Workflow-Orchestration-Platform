import { useQuery } from '@tanstack/react-query';
import { KeyRound, RefreshCw } from 'lucide-react';
import { DataTable } from '../components/DataTable.jsx';
import { EmptyState } from '../components/EmptyState.jsx';
import { ErrorState } from '../components/ErrorState.jsx';
import { StatCardSkeleton } from '../components/Skeleton.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';
import { Button } from '../components/ui/button.jsx';
import { Card, CardContent, CardHeader } from '../components/ui/card.jsx';
import { useTenant } from '../context/TenantContext.jsx';
import { apiFetch } from '../lib/api-client.js';

const JOB_COLUMNS = [
  {
    key: 'id',
    header: 'Job ID',
    render: (job) => <span className="font-mono text-[11px] text-[var(--text-secondary)]">{job.id.slice(0, 8)}…</span>,
  },
  {
    key: 'type',
    header: 'Type',
    render: (job) => <span className="font-mono font-medium">{job.type}</span>,
  },
  {
    key: 'queue',
    header: 'Queue',
    render: (job) => <span className="font-mono text-[var(--text-secondary)]">{job.queue}</span>,
  },
  {
    key: 'priority',
    header: 'Priority',
    render: (job) => <span className="capitalize text-[var(--text-secondary)]">{job.priority}</span>,
  },
  {
    key: 'status',
    header: 'Status',
    render: (job) => <StatusBadge status={job.status} />,
  },
  {
    key: 'attempts',
    header: 'Attempts',
    className: 'text-right font-mono',
    render: (job) => `${job.attempts}/${job.max_attempts}`,
  },
];

export function OverviewPage() {
  const { activeProfile } = useTenant();
  const hasKey = Boolean(activeProfile.apiKey);

  const jobsQuery = useQuery({
    queryKey: ['jobs', 'overview', activeProfile.id],
    queryFn: () => apiFetch('/jobs?limit=10', { apiKey: activeProfile.apiKey }),
    enabled: hasKey,
    refetchInterval: 5_000,
    retry: false,
  });

  const jobs = jobsQuery.data?.jobs ?? [];
  const counts = jobs.reduce(
    (acc, j) => {
      if (j.status === 'PENDING' || j.status === 'QUEUED') acc.queued += 1;
      else if (j.status === 'RUNNING') acc.running += 1;
      else if (j.status === 'COMPLETED') acc.succeeded += 1;
      else if (j.status === 'DEAD_LETTER') acc.dead += 1;
      return acc;
    },
    { queued: 0, running: 0, succeeded: 0, dead: 0 },
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Control Plane Overview</h2>
          <p className="text-xs text-[var(--text-secondary)]">
            Real-time queue health, recent job executions, and design-system preview.
          </p>
        </div>
        {hasKey && (
          <Button variant="secondary" size="sm" onClick={() => jobsQuery.refetch()}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
        )}
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {jobsQuery.isPending && hasKey ? (
          <>
            <StatCardSkeleton />
            <StatCardSkeleton />
            <StatCardSkeleton />
            <StatCardSkeleton />
          </>
        ) : (
          [
            { label: 'Queued', value: counts.queued, accent: 'text-sky-500' },
            { label: 'Running', value: counts.running, accent: 'text-indigo-500' },
            { label: 'Succeeded', value: counts.succeeded, accent: 'text-emerald-500' },
            { label: 'Dead Letter', value: counts.dead, accent: 'text-rose-500' },
          ].map((stat) => (
            <Card key={stat.label}>
              <CardContent className="p-3.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
                  {stat.label}
                </p>
                <p className={`mt-1 font-mono text-2xl font-semibold ${stat.accent}`}>{stat.value}</p>
              </CardContent>
            </Card>
          ))
        )}
      </div>

      {/* Status Badge Showcase + Recent Jobs */}
      <Card>
        <CardHeader>
          <span className="text-xs font-semibold">Recent Jobs</span>
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusBadge status="QUEUED" />
            <StatusBadge status="RUNNING" />
            <StatusBadge status="COMPLETED" />
            <StatusBadge status="FAILED" />
            <StatusBadge status="DEAD_LETTER" />
          </div>
        </CardHeader>

        {!hasKey ? (
          <EmptyState
            icon={KeyRound}
            title="Connect a tenant API key"
            description="Open the Tenant switcher in the top bar and paste your ff_... API key from `npm run seed:key` to load live jobs."
          />
        ) : jobsQuery.isError ? (
          <div className="p-4">
            <ErrorState error={jobsQuery.error} onRetry={() => jobsQuery.refetch()} />
          </div>
        ) : (
          <DataTable
            columns={JOB_COLUMNS}
            rows={jobs}
            getRowKey={(j) => j.id}
            isLoading={jobsQuery.isPending}
            emptyTitle="No jobs yet"
            emptyDescription="Submit a job via POST /jobs to watch it flow through FlowForge."
          />
        )}
      </Card>
    </div>
  );
}
