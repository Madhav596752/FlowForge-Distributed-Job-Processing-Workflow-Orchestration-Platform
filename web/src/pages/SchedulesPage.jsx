import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, KeyRound, Pause, Play, Plus, Trash2, Zap } from 'lucide-react';
import { useEffect, useState } from 'react';
import { EmptyState } from '../components/EmptyState.jsx';
import { ErrorState } from '../components/ErrorState.jsx';
import { TableSkeleton } from '../components/Skeleton.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';
import { Button } from '../components/ui/button.jsx';
import { Card, CardContent, CardHeader } from '../components/ui/card.jsx';
import { Input } from '../components/ui/input.jsx';
import { useTenant } from '../context/TenantContext.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { apiFetch } from '../lib/api-client.js';

export function SchedulesPage() {
  const { activeProfile } = useTenant();
  const { toast } = useToast();
  const hasKey = Boolean(activeProfile.apiKey);
  const queryClient = useQueryClient();

  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [jobType, setJobType] = useState('send_email');
  const [queue, setQueue] = useState('emails');
  const [cronExpr, setCronExpr] = useState('0 9 * * 1');
  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [misfirePolicy, setMisfirePolicy] = useState('run_once');

  const schedulesQuery = useQuery({
    queryKey: ['schedules-list', activeProfile.id],
    queryFn: () => apiFetch('/schedules', { apiKey: activeProfile.apiKey }),
    enabled: hasKey,
    retry: false,
  });

  const previewQuery = useQuery({
    queryKey: ['schedule-preview', activeProfile.id, cronExpr, timezone],
    queryFn: () =>
      apiFetch('/schedules/preview', {
        method: 'POST',
        apiKey: activeProfile.apiKey,
        body: { cron_expr: cronExpr, timezone },
      }),
    enabled: hasKey && showCreate && Boolean(cronExpr.trim()),
    retry: false,
  });

  useEffect(() => {
    if (!showCreate) return;
    void previewQuery.refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showCreate]);

  const createMutation = useMutation({
    mutationFn: () =>
      apiFetch('/schedules', {
        method: 'POST',
        apiKey: activeProfile.apiKey,
        body: {
          name: name.trim(),
          job_type: jobType,
          queue: queue.trim() || 'default',
          cron_expr: cronExpr.trim(),
          timezone,
          misfire_policy: misfirePolicy,
        },
      }),
    onSuccess: () => {
      const createdName = name.trim();
      setName('');
      setShowCreate(false);
      void queryClient.invalidateQueries({ queryKey: ['schedules-list'] });
      toast({ title: 'Schedule created', description: createdName, variant: 'success' });
    },
    onError: (err) => toast({ title: 'Failed to create schedule', description: err.message, variant: 'error' }),
  });

  const actionMutation = useMutation({
    mutationFn: ({ id, action, method = 'POST' }) =>
      apiFetch(`/schedules/${id}${action}`, { method, apiKey: activeProfile.apiKey }),
    onSuccess: (_data, vars) => {
      void queryClient.invalidateQueries({ queryKey: ['schedules-list'] });
      void queryClient.invalidateQueries({ queryKey: ['jobs-list'] });
      const msg =
        vars.method === 'DELETE'
          ? 'Schedule deleted'
          : vars.action === '/run'
            ? 'Schedule triggered manually'
            : vars.action === '/pause'
              ? 'Schedule paused'
              : 'Schedule resumed';
      toast({ title: msg, variant: 'success' });
    },
    onError: (err) => toast({ title: 'Schedule action failed', description: err.message, variant: 'error' }),
  });

  if (!hasKey) {
    return (
      <Card>
        <EmptyState icon={KeyRound} title="No API key selected" description="Connect a tenant API key in the top bar." />
      </Card>
    );
  }

  const schedules = schedulesQuery.data?.schedules ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Cron Schedules</h2>
          <p className="text-xs text-[var(--text-secondary)]">
            Timezone-aware recurring jobs with misfire policies, pause/resume, and manual Run Now.
          </p>
        </div>
        <Button variant="primary" size="sm" onClick={() => setShowCreate((v) => !v)}>
          <Plus className="h-3.5 w-3.5" />
          New Schedule
        </Button>
      </div>

      {showCreate && (
        <Card>
          <CardHeader>
            <span className="text-xs font-semibold">Create Recurring Schedule</span>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-[var(--text-secondary)]">Schedule Name</label>
                <Input placeholder="weekly-digest" value={name} onChange={(e) => setName(e.target.value)} />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-[var(--text-secondary)]">Job Type</label>
                <select
                  value={jobType}
                  onChange={(e) => setJobType(e.target.value)}
                  className="h-8 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs"
                >
                  <option value="send_email">send_email</option>
                  <option value="generate_report">generate_report</option>
                  <option value="resize_image">resize_image</option>
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-[var(--text-secondary)]">Queue</label>
                <Input value={queue} onChange={(e) => setQueue(e.target.value)} />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-[var(--text-secondary)]">Cron Expression</label>
                <Input value={cronExpr} onChange={(e) => setCronExpr(e.target.value)} className="font-mono" />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-[var(--text-secondary)]">Timezone</label>
                <select
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  className="h-8 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs"
                >
                  <option value="UTC">UTC</option>
                  <option value="Asia/Kolkata">Asia/Kolkata</option>
                  <option value="America/New_York">America/New_York</option>
                  <option value="Europe/London">Europe/London</option>
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-[var(--text-secondary)]">Misfire Policy</label>
                <select
                  value={misfirePolicy}
                  onChange={(e) => setMisfirePolicy(e.target.value)}
                  className="h-8 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs"
                >
                  <option value="run_once">run_once (catch up once)</option>
                  <option value="skip">skip (skip missed)</option>
                </select>
              </div>
            </div>

            {/* Human-Readable Cron Preview + Next 5 Runs */}
            <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-muted)]/50 p-3 text-xs">
              {previewQuery.isError ? (
                <p className="text-rose-500">{previewQuery.error.message}</p>
              ) : previewQuery.data ? (
                <div className="space-y-2">
                  <div className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
                    <CalendarClock className="h-3.5 w-3.5 text-indigo-500" />
                    <span>{previewQuery.data.description}</span>
                    <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                      ({previewQuery.data.timezone})
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {previewQuery.data.next_runs.map((iso, i) => (
                      <span
                        key={iso}
                        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                      >
                        #{i + 1}: {new Date(iso).toLocaleString()}
                      </span>
                    ))}
                  </div>
                </div>
              ) : (
                <span className="text-[var(--text-secondary)]">Computing next 5 runs…</span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <Button
                variant="primary"
                size="sm"
                disabled={!name.trim() || createMutation.isPending || previewQuery.isError}
                onClick={() => createMutation.mutate()}
              >
                {createMutation.isPending ? 'Creating…' : 'Create Schedule'}
              </Button>
              {createMutation.isError && (
                <span className="text-xs text-rose-500">{createMutation.error.message}</span>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        {schedulesQuery.isError ? (
          <div className="p-4">
            <ErrorState error={schedulesQuery.error} onRetry={() => schedulesQuery.refetch()} />
          </div>
        ) : schedulesQuery.isPending ? (
          <TableSkeleton rows={4} cols={6} />
        ) : schedules.length === 0 ? (
          <EmptyState
            icon={CalendarClock}
            title="No schedules configured"
            description="Create a recurring cron schedule above."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-muted)]/60 text-[11px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
                  <th className="px-4 py-2.5">Name</th>
                  <th className="px-4 py-2.5">Cron / TZ</th>
                  <th className="px-4 py-2.5">Job Type</th>
                  <th className="px-4 py-2.5">Next Run</th>
                  <th className="px-4 py-2.5">State</th>
                  <th className="px-4 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {schedules.map((s) => (
                  <tr key={s.id} className="hover:bg-[var(--bg-muted)]/40">
                    <td className="px-4 py-2.5 font-medium">{s.name}</td>
                    <td className="px-4 py-2.5 font-mono text-[11px]">
                      {s.cron_expr} <span className="text-[var(--text-secondary)]">({s.timezone})</span>
                    </td>
                    <td className="px-4 py-2.5 font-mono">{s.job_type}</td>
                    <td className="px-4 py-2.5 font-mono text-[11px] text-[var(--text-secondary)]">
                      {new Date(s.next_run_at).toLocaleString()}
                    </td>
                    <td className="px-4 py-2.5">
                      <StatusBadge status={s.enabled ? 'SUCCEEDED' : 'CANCELLED'} />
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <div className="inline-flex items-center gap-1">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => actionMutation.mutate({ id: s.id, action: '/run-now' })}
                        >
                          <Zap className="h-3 w-3" />
                          Run Now
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            actionMutation.mutate({ id: s.id, action: s.enabled ? '/pause' : '/resume' })
                          }
                        >
                          {s.enabled ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
                          {s.enabled ? 'Pause' : 'Resume'}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => actionMutation.mutate({ id: s.id, action: '', method: 'DELETE' })}
                        >
                          <Trash2 className="h-3 w-3 text-rose-500" />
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
