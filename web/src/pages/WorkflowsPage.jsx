import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { GitFork, KeyRound, Plus, Sparkles, XCircle } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { DagGraph } from '../components/DagGraph.jsx';
import { EmptyState } from '../components/EmptyState.jsx';
import { ErrorState } from '../components/ErrorState.jsx';
import { Skeleton } from '../components/Skeleton.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';
import { Button } from '../components/ui/button.jsx';
import { Card, CardContent, CardHeader } from '../components/ui/card.jsx';
import { Input } from '../components/ui/input.jsx';
import { useTenant } from '../context/TenantContext.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { useJobEvents } from '../hooks/useJobEvents.js';
import { apiFetch } from '../lib/api-client.js';
import { cn } from '../lib/utils.js';

const DIAMOND_PRESET = [
  { key: 'extract', type: 'generate_report', payload: { durationMs: 400 } },
  { key: 'transform_users', type: 'resize_image', depends_on: ['extract'], payload: { durationMs: 450 } },
  { key: 'transform_orders', type: 'resize_image', depends_on: ['extract'], payload: { durationMs: 550 } },
  {
    key: 'load_warehouse',
    type: 'generate_report',
    depends_on: ['transform_users', 'transform_orders'],
    payload: { durationMs: 400 },
  },
  { key: 'notify', type: 'send_email', depends_on: ['load_warehouse'], payload: { durationMs: 250 } },
];

const FAIL_PARENT_PRESET = [
  { key: 'fetch_data', type: 'generate_report', max_attempts: 1, payload: { durationMs: 250, failureRate: 1 } },
  { key: 'downstream_a', type: 'send_email', depends_on: ['fetch_data'], payload: { durationMs: 200 } },
  { key: 'downstream_b', type: 'resize_image', depends_on: ['downstream_a'], payload: { durationMs: 200 } },
];

export function WorkflowsPage() {
  const { activeProfile } = useTenant();
  const { toast } = useToast();
  const hasKey = Boolean(activeProfile.apiKey);
  const queryClient = useQueryClient();

  useJobEvents({ apiKey: activeProfile.apiKey, profileId: activeProfile.id });

  const [selectedId, setSelectedId] = useState(/** @type {string | null} */ (null));
  const [showCreate, setShowCreate] = useState(false);
  const [wfName, setWfName] = useState('Diamond ETL Pipeline');
  const [stepsJson, setStepsJson] = useState(() => JSON.stringify(DIAMOND_PRESET, null, 2));

  const listQuery = useQuery({
    queryKey: ['workflows-list', activeProfile.id],
    queryFn: () => apiFetch('/workflows', { apiKey: activeProfile.apiKey }),
    enabled: hasKey,
    refetchInterval: 2_500,
    retry: false,
  });

  const workflows = useMemo(() => listQuery.data?.workflows ?? [], [listQuery.data]);

  useEffect(() => {
    if (!selectedId && workflows.length > 0) {
      setSelectedId(workflows[0].id);
    }
  }, [selectedId, workflows]);

  const detailQuery = useQuery({
    queryKey: ['workflow-detail', activeProfile.id, selectedId],
    queryFn: () => apiFetch(`/workflows/${selectedId}`, { apiKey: activeProfile.apiKey }),
    enabled: hasKey && Boolean(selectedId),
    refetchInterval: 1_500,
    retry: false,
  });

  const createMutation = useMutation({
    mutationFn: async () => {
      let parsedSteps;
      try {
        parsedSteps = JSON.parse(stepsJson);
      } catch {
        throw new Error('Steps must be valid JSON');
      }
      return apiFetch('/workflows', {
        method: 'POST',
        apiKey: activeProfile.apiKey,
        body: { name: wfName.trim() || 'Untitled Workflow', steps: parsedSteps },
      });
    },
    onSuccess: (data) => {
      setShowCreate(false);
      setSelectedId(data.workflow.id);
      void queryClient.invalidateQueries({ queryKey: ['workflows-list'] });
      void queryClient.invalidateQueries({ queryKey: ['jobs-list'] });
      toast({
        title: 'Workflow started',
        description: `${data.workflow.name} (${data.jobs.length} steps)`,
        variant: 'success',
      });
    },
    onError: (err) => {
      toast({ title: 'Workflow rejected', description: err.message, variant: 'error' });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (id) =>
      apiFetch(`/workflows/${id}/cancel`, { method: 'POST', apiKey: activeProfile.apiKey }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['workflows-list'] });
      void queryClient.invalidateQueries({ queryKey: ['workflow-detail'] });
      toast({ title: 'Workflow cancelled', variant: 'info' });
    },
    onError: (err) => toast({ title: 'Cancel failed', description: err.message, variant: 'error' }),
  });

  if (!hasKey) {
    return (
      <Card>
        <EmptyState
          icon={KeyRound}
          title="No API key selected"
          description="Connect a tenant API key in the top bar."
        />
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Workflows (DAG)</h2>
          <p className="text-xs text-[var(--text-secondary)]">
            Directed Acyclic Graphs with cycle detection, fan-out/fan-in joins, and cascading failure cancellation.
          </p>
        </div>
        <Button variant="primary" size="sm" onClick={() => setShowCreate((v) => !v)}>
          <Plus className="h-3.5 w-3.5" />
          New Workflow
        </Button>
      </div>

      {showCreate && (
        <Card>
          <CardHeader>
            <span className="text-xs font-semibold">Create DAG Workflow</span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setWfName('Diamond ETL Pipeline');
                  setStepsJson(JSON.stringify(DIAMOND_PRESET, null, 2));
                }}
              >
                <Sparkles className="h-3 w-3" />
                Diamond ETL Preset
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setWfName('Failure Cascade Demo');
                  setStepsJson(JSON.stringify(FAIL_PARENT_PRESET, null, 2));
                }}
              >
                Failure Cascade Preset
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--text-secondary)]">Workflow Name</label>
              <Input value={wfName} onChange={(e) => setWfName(e.target.value)} />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--text-secondary)]">
                Steps JSON (`key`, `type`, `depends_on`, `payload`)
              </label>
              <textarea
                rows={10}
                value={stepsJson}
                onChange={(e) => setStepsJson(e.target.value)}
                className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 font-mono text-[11px]"
              />
            </div>
            {createMutation.isError && (
              <p className="text-xs text-rose-600 dark:text-rose-400">{createMutation.error.message}</p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setShowCreate(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={createMutation.isPending}
                onClick={() => createMutation.mutate()}
              >
                {createMutation.isPending ? 'Creating…' : 'Launch Workflow'}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {listQuery.isError ? (
        <ErrorState error={listQuery.error} onRetry={() => listQuery.refetch()} />
      ) : listQuery.isPending ? (
        <Skeleton className="h-56 w-full" />
      ) : workflows.length === 0 ? (
        <Card>
          <EmptyState
            icon={GitFork}
            title="No workflows yet"
            description="Click New Workflow to launch a Diamond ETL DAG and watch nodes turn green live."
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* Workflow List */}
          <Card className="lg:col-span-1">
            <CardHeader>
              <span className="text-xs font-semibold">Recent Workflows</span>
              <span className="font-mono text-[11px] text-[var(--text-secondary)]">{workflows.length}</span>
            </CardHeader>
            <div className="divide-y divide-[var(--border-subtle)]">
              {workflows.map((wf) => (
                <button
                  key={wf.id}
                  type="button"
                  onClick={() => setSelectedId(wf.id)}
                  className={cn(
                    'flex w-full items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-[var(--bg-muted)]/60',
                    selectedId === wf.id && 'bg-[var(--bg-muted)]',
                  )}
                >
                  <div className="min-w-0">
                    <p className="truncate text-xs font-semibold">{wf.name}</p>
                    <p className="mt-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                      {wf.completed_steps}/{wf.total_steps} steps done
                    </p>
                  </div>
                  <StatusBadge status={wf.status} />
                </button>
              ))}
            </div>
          </Card>

          {/* Live DAG Graph */}
          <Card className="lg:col-span-2">
            <CardHeader>
              <div className="flex items-center gap-2">
                <GitFork className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span className="text-xs font-semibold">
                  {detailQuery.data?.workflow?.name ?? 'Workflow Graph'}
                </span>
                {detailQuery.data?.workflow && (
                  <StatusBadge status={detailQuery.data.workflow.status} />
                )}
              </div>
              {detailQuery.data?.workflow?.status === 'RUNNING' && (
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={cancelMutation.isPending}
                  onClick={() => cancelMutation.mutate(detailQuery.data.workflow.id)}
                >
                  <XCircle className="h-3.5 w-3.5" />
                  Cancel Workflow
                </Button>
              )}
            </CardHeader>
            <CardContent className="space-y-3">
              {detailQuery.isPending ? (
                <Skeleton className="h-56 w-full" />
              ) : detailQuery.isError ? (
                <ErrorState error={detailQuery.error} onRetry={() => detailQuery.refetch()} />
              ) : (
                <>
                  <DagGraph
                    nodes={detailQuery.data.nodes ?? []}
                    edges={detailQuery.data.edges ?? []}
                  />
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    Click any node in the graph to inspect its job payload, attempts, and logs.
                  </p>
                </>
              )}
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
