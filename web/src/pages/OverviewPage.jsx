import { useQuery } from '@tanstack/react-query';
import { Activity, KeyRound, Plus, Radio } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { EmptyState } from '../components/EmptyState.jsx';
import { ErrorState } from '../components/ErrorState.jsx';
import { LoadGeneratorPanel } from '../components/LoadGeneratorPanel.jsx';
import { Skeleton, StatCardSkeleton } from '../components/Skeleton.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';
import { SubmitJobDialog } from '../components/SubmitJobDialog.jsx';
import { Button } from '../components/ui/button.jsx';
import { Card, CardContent, CardHeader } from '../components/ui/card.jsx';
import { useTenant } from '../context/TenantContext.jsx';
import { useJobEvents } from '../hooks/useJobEvents.js';
import { apiFetch } from '../lib/api-client.js';
import { cn } from '../lib/utils.js';

const STATUS_BAR_COLORS = {
  PENDING: '#38bdf8',
  QUEUED: '#0ea5e9',
  RUNNING: '#6366f1',
  RETRY_WAIT: '#f59e0b',
  COMPLETED: '#10b981',
  DEAD_LETTER: '#ef4444',
  CANCELLED: '#71717a',
};

/** @param {string} iso */
function formatShortTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return iso;
  }
}

export function OverviewPage() {
  const { activeProfile } = useTenant();
  const hasKey = Boolean(activeProfile.apiKey);
  const [submitOpen, setSubmitOpen] = useState(false);

  const { streamStatus } = useJobEvents({
    apiKey: activeProfile.apiKey,
    profileId: activeProfile.id,
  });

  const statsQuery = useQuery({
    queryKey: ['overview-stats', activeProfile.id],
    queryFn: () => apiFetch('/stats/overview', { apiKey: activeProfile.apiKey }),
    enabled: hasKey,
    retry: false,
  });

  if (!hasKey) {
    return (
      <div className="space-y-6">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Control Plane Overview</h2>
          <p className="text-xs text-[var(--text-secondary)]">
            Real-time queue health, throughput charts, and live job activity feed.
          </p>
        </div>
        <Card>
          <EmptyState
            icon={KeyRound}
            title="Connect a tenant API key"
            description="Open the Tenant switcher in the top bar and paste your ff_... API key from `npm run seed:key` to stream live metrics."
          />
        </Card>
      </div>
    );
  }

  if (statsQuery.isError) {
    return <ErrorState error={statsQuery.error} onRetry={() => statsQuery.refetch()} />;
  }

  const kpis = statsQuery.data?.kpis ?? {
    queueDepth: 0,
    throughputPerMin: 0,
    successRate: 100,
    activeWorkers: 0,
  };
  const timeseries = statsQuery.data?.timeseries ?? [];
  const breakdown = statsQuery.data?.statusBreakdown ?? [];
  const activity = statsQuery.data?.recentActivity ?? [];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Control Plane Overview</h2>
          <p className="text-xs text-[var(--text-secondary)]">
            Live queue telemetry streamed over Server-Sent Events (`/events`).
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium">
            <Radio
              className={cn(
                'h-3 w-3',
                streamStatus === 'connected'
                  ? 'text-emerald-500 animate-pulse'
                  : streamStatus === 'connecting'
                    ? 'text-amber-500'
                    : 'text-zinc-500',
              )}
            />
            <span className="font-mono">SSE: {streamStatus}</span>
          </div>
          <Button variant="primary" size="sm" onClick={() => setSubmitOpen(true)}>
            <Plus className="h-3.5 w-3.5" />
            Submit Test Job
          </Button>
        </div>
      </div>

      <SubmitJobDialog open={submitOpen} onClose={() => setSubmitOpen(false)} />

      {/* 4 Live KPI Stat Cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {statsQuery.isPending ? (
          <>
            <StatCardSkeleton />
            <StatCardSkeleton />
            <StatCardSkeleton />
            <StatCardSkeleton />
          </>
        ) : (
          [
            { label: 'Queue Depth', value: kpis.queueDepth, accent: 'text-sky-500', sub: 'Pending / Queued / Running' },
            { label: 'Throughput / min', value: kpis.throughputPerMin, accent: 'text-indigo-500', sub: 'Jobs finished last 60s' },
            { label: 'Success Rate', value: `${kpis.successRate}%`, accent: 'text-emerald-500', sub: 'Completed vs Dead-Letter' },
            { label: 'Active Workers', value: kpis.activeWorkers, accent: 'text-[var(--text-primary)]', sub: 'Live Redis heartbeats' },
          ].map((stat) => (
            <Card key={stat.label}>
              <CardContent className="p-3.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
                  {stat.label}
                </p>
                <p className={`mt-1 font-mono text-2xl font-semibold ${stat.accent}`}>{stat.value}</p>
                <p className="mt-0.5 text-[10px] text-[var(--text-secondary)]">{stat.sub}</p>
              </CardContent>
            </Card>
          ))
        )}
      </div>

      {/* Charts Row: Recharts Line Chart + Bar Chart */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <span className="text-xs font-semibold">Job Throughput (Last 60 Minutes)</span>
            <span className="font-mono text-[10px] text-[var(--text-secondary)]">UTC buckets</span>
          </CardHeader>
          <CardContent className="h-64 pt-4">
            {statsQuery.isPending ? (
              <Skeleton className="h-full w-full" />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={timeseries}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" />
                  <XAxis dataKey="label" tick={{ fontSize: 10, fill: 'var(--text-secondary)' }} minTickGap={24} />
                  <YAxis tick={{ fontSize: 10, fill: 'var(--text-secondary)' }} allowDecimals={false} width={32} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border-subtle)',
                      fontSize: '12px',
                      borderRadius: '8px',
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: '11px' }} />
                  <Line type="monotone" dataKey="enqueued" name="Enqueued" stroke="#0ea5e9" strokeWidth={2} dot={false} />
                  <Line type="monotone" dataKey="completed" name="Completed" stroke="#10b981" strokeWidth={2} dot={false} />
                  <Line type="monotone" dataKey="failed" name="Dead" stroke="#ef4444" strokeWidth={2} dot={false} />
                </LineChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <span className="text-xs font-semibold">Jobs by Status</span>
            <span className="font-mono text-[10px] text-[var(--text-secondary)]">All time</span>
          </CardHeader>
          <CardContent className="h-64 pt-4">
            {statsQuery.isPending ? (
              <Skeleton className="h-full w-full" />
            ) : breakdown.length === 0 ? (
              <EmptyState title="No jobs yet" description="Submit jobs to see status distribution." className="py-8" />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={breakdown}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" />
                  <XAxis dataKey="status" tick={{ fontSize: 9, fill: 'var(--text-secondary)' }} />
                  <YAxis tick={{ fontSize: 10, fill: 'var(--text-secondary)' }} allowDecimals={false} width={28} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border-subtle)',
                      fontSize: '12px',
                      borderRadius: '8px',
                    }}
                  />
                  <Bar dataKey="count" name="Jobs" radius={[4, 4, 0, 0]}>
                    {breakdown.map((entry) => (
                      <Cell key={entry.status} fill={STATUS_BAR_COLORS[entry.status] ?? '#6366f1'} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Live Activity Feed */}
      <Card>
        <CardHeader>
          <span className="flex items-center gap-2 text-xs font-semibold">
            <Activity className="h-3.5 w-3.5 text-indigo-500" />
            Live Activity Feed
          </span>
          <span className="font-mono text-[10px] text-[var(--text-secondary)]">Latest 15 events</span>
        </CardHeader>
        {statsQuery.isPending ? (
          <div className="p-4 space-y-2">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
          </div>
        ) : activity.length === 0 ? (
          <EmptyState title="No activity yet" description="Recent job state transitions will stream here in real time." />
        ) : (
          <div className="divide-y divide-[var(--border-subtle)]">
            {activity.map((item) => (
              <Link
                key={`${item.id}-${item.updated_at}`}
                to={`/jobs/${item.id}`}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs hover:bg-[var(--bg-muted)]/40"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <StatusBadge status={item.status} />
                  <span className="font-mono font-medium truncate">{item.type}</span>
                  <span className="rounded bg-[var(--bg-muted)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                    {item.queue}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--text-secondary)]">{item.id.slice(0, 8)}</span>
                </div>
                <div className="flex items-center gap-3 font-mono text-[11px] text-[var(--text-secondary)]">
                  <span>
                    try {item.attempts}/{item.max_attempts}
                  </span>
                  <span>{formatShortTime(item.updated_at)}</span>
                </div>
              </Link>
            ))}
          </div>
        )}
      </Card>

      <LoadGeneratorPanel />
    </div>
  );
}
