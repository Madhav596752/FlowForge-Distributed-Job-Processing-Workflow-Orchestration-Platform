import { useQuery } from '@tanstack/react-query';
import { DataTable } from '../components/DataTable.jsx';
import { EmptyState } from '../components/EmptyState.jsx';
import { ErrorState } from '../components/ErrorState.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';
import { Card, CardHeader } from '../components/ui/card.jsx';
import { useTenant } from '../context/TenantContext.jsx';
import { apiFetch } from '../lib/api-client.js';

/**
 * Shared live table page shell for Jobs, Schedules, DLQ, and API Keys & Audit.
 * @param {{
 *   title: string,
 *   subtitle: string,
 *   queryKey: string,
 *   endpoint: string,
 *   extractRows: (data: any) => any[],
 *   columns: Array<{ key: string, header: string, className?: string, render: (row: any) => React.ReactNode }>,
 *   emptyTitle: string,
 *   emptyDescription: string,
 * }} props
 */
function ResourceListPage({ title, subtitle, queryKey, endpoint, extractRows, columns, emptyTitle, emptyDescription }) {
  const { activeProfile } = useTenant();
  const hasKey = Boolean(activeProfile.apiKey);

  const query = useQuery({
    queryKey: [queryKey, activeProfile.id],
    queryFn: () => apiFetch(endpoint, { apiKey: activeProfile.apiKey }),
    enabled: hasKey,
    retry: false,
  });

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
        <p className="text-xs text-[var(--text-secondary)]">{subtitle}</p>
      </div>
      <Card>
        <CardHeader>
          <span className="text-xs font-semibold">{title}</span>
        </CardHeader>
        {!hasKey ? (
          <EmptyState title="No API key selected" description="Select or paste a tenant API key in the top bar." />
        ) : query.isError ? (
          <div className="p-4">
            <ErrorState error={query.error} onRetry={() => query.refetch()} />
          </div>
        ) : (
          <DataTable
            columns={columns}
            rows={query.data ? extractRows(query.data) : []}
            getRowKey={(r) => String(r.id)}
            isLoading={query.isPending}
            emptyTitle={emptyTitle}
            emptyDescription={emptyDescription}
          />
        )}
      </Card>
    </div>
  );
}

export function JobsPage() {
  return (
    <ResourceListPage
      title="Jobs Explorer"
      subtitle="All jobs scoped to the active tenant."
      queryKey="jobs-list"
      endpoint="/jobs?limit=25"
      extractRows={(d) => d.jobs ?? []}
      emptyTitle="No jobs found"
      emptyDescription="Jobs submitted via POST /jobs will appear here."
      columns={[
        { key: 'id', header: 'ID', render: (r) => <span className="font-mono text-[11px]">{r.id.slice(0, 8)}…</span> },
        { key: 'type', header: 'Type', render: (r) => <span className="font-mono font-medium">{r.type}</span> },
        { key: 'queue', header: 'Queue', render: (r) => <span className="font-mono">{r.queue}</span> },
        { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
        { key: 'attempts', header: 'Attempts', className: 'font-mono', render: (r) => `${r.attempts}/${r.max_attempts}` },
      ]}
    />
  );
}

export function SchedulesPage() {
  return (
    <ResourceListPage
      title="Cron Schedules"
      subtitle="Recurring timezone-aware schedules."
      queryKey="schedules-list"
      endpoint="/schedules"
      extractRows={(d) => d.schedules ?? []}
      emptyTitle="No schedules configured"
      emptyDescription="Create a recurring cron schedule via POST /schedules."
      columns={[
        { key: 'name', header: 'Name', render: (r) => <span className="font-medium">{r.name}</span> },
        { key: 'cron', header: 'Cron', render: (r) => <span className="font-mono">{r.cron_expr}</span> },
        { key: 'tz', header: 'Timezone', render: (r) => <span className="font-mono">{r.timezone}</span> },
        { key: 'type', header: 'Job Type', render: (r) => <span className="font-mono">{r.job_type}</span> },
        { key: 'enabled', header: 'State', render: (r) => <StatusBadge status={r.enabled ? 'SUCCEEDED' : 'CANCELLED'} /> },
      ]}
    />
  );
}

export function DlqPage() {
  return (
    <ResourceListPage
      title="Dead-Letter Queue"
      subtitle="Jobs that exhausted max_attempts and await inspection or replay."
      queryKey="dlq-list"
      endpoint="/dlq"
      extractRows={(d) => d.jobs ?? []}
      emptyTitle="Dead-letter queue is empty"
      emptyDescription="Zero failed jobs waiting for replay."
      columns={[
        { key: 'id', header: 'ID', render: (r) => <span className="font-mono text-[11px]">{r.id.slice(0, 8)}…</span> },
        { key: 'type', header: 'Type', render: (r) => <span className="font-mono font-medium">{r.type}</span> },
        { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
        { key: 'err', header: 'Last Error', render: (r) => <span className="font-mono text-[11px] text-rose-500">{r.last_error || '-'}</span> },
      ]}
    />
  );
}

export function SettingsPage() {
  return (
    <ResourceListPage
      title="API Keys & Audit"
      subtitle="Hashed tenant API keys (prefix only; raw secrets are never stored)."
      queryKey="keys-list"
      endpoint="/api-keys"
      extractRows={(d) => d.api_keys ?? []}
      emptyTitle="No API keys"
      emptyDescription="Mint a key with POST /api-keys or npm run seed:key."
      columns={[
        { key: 'name', header: 'Name', render: (r) => <span className="font-medium">{r.name}</span> },
        { key: 'prefix', header: 'Prefix', render: (r) => <span className="font-mono">{r.key_prefix}</span> },
        { key: 'scopes', header: 'Scopes', render: (r) => <span className="font-mono text-[11px]">{(r.scopes ?? []).join(', ')}</span> },
        { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.revoked_at ? 'DEAD_LETTER' : 'SUCCEEDED'} /> },
      ]}
    />
  );
}
