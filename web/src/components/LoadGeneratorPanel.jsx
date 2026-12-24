import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Flame } from 'lucide-react';
import { useState } from 'react';
import { useTenant } from '../context/TenantContext.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { apiFetch } from '../lib/api-client.js';
import { Button } from './ui/button.jsx';
import { Card, CardContent, CardHeader } from './ui/card.jsx';

/**
 * 1-click demo load generator (100 or 1000 sample jobs) for watching live charts & workers.
 */
export function LoadGeneratorPanel() {
  const { activeProfile } = useTenant();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [failureRate, setFailureRate] = useState(0.05);

  const loadMutation = useMutation({
    mutationFn: (count) =>
      apiFetch('/jobs/demo-load', {
        method: 'POST',
        apiKey: activeProfile.apiKey,
        body: { count, failure_rate: failureRate },
      }),
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: ['jobs-list'] });
      void queryClient.invalidateQueries({ queryKey: ['overview-stats'] });
      toast({
        title: `Enqueued ${data.created} demo jobs`,
        description: 'Watch Overview & Workers update live via SSE.',
        variant: 'success',
      });
    },
    onError: (err) => {
      toast({
        title: 'Load generation failed',
        description: err.message,
        variant: 'error',
      });
    },
  });

  if (!activeProfile.apiKey) return null;

  return (
    <Card>
      <CardHeader>
        <span className="flex items-center gap-2 text-xs font-semibold">
          <Flame className="h-3.5 w-3.5 text-amber-500" />
          Demo Load Generator
        </span>
        <span className="font-mono text-[10px] text-[var(--text-secondary)]">
          Mixed priorities & handlers
        </span>
      </CardHeader>
      <CardContent className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs">
          <span className="text-[var(--text-secondary)]">Simulated failure rate:</span>
          <select
            value={String(failureRate)}
            onChange={(e) => setFailureRate(Number(e.target.value))}
            className="h-7 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs"
          >
            <option value="0">0% (all succeed)</option>
            <option value="0.05">5% (realistic)</option>
            <option value="0.25">25% (heavy retries)</option>
          </select>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            disabled={loadMutation.isPending}
            onClick={() => loadMutation.mutate(100)}
          >
            Generate 100 Jobs
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={loadMutation.isPending}
            onClick={() => loadMutation.mutate(1000)}
          >
            Generate 1000 Jobs
          </Button>
        </div>

        {loadMutation.isSuccess && (
          <p className="w-full font-mono text-[11px] text-emerald-600 dark:text-emerald-400">
            Enqueued {loadMutation.data.created} demo jobs! Watch Overview & Workers update via SSE.
          </p>
        )}
        {loadMutation.isError && (
          <p className="w-full text-xs text-rose-600 dark:text-rose-400">{loadMutation.error.message}</p>
        )}
      </CardContent>
    </Card>
  );
}
