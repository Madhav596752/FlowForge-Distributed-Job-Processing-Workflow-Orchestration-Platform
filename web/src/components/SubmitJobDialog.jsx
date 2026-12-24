import { useMutation, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTenant } from '../context/TenantContext.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { apiFetch } from '../lib/api-client.js';
import { Button } from './ui/button.jsx';
import { Input } from './ui/input.jsx';

/**
 * Modal dialog to submit a custom test job (type, queue, priority, durationMs, failureRate, payload JSON).
 * @param {{ open: boolean, onClose: () => void }} props
 */
export function SubmitJobDialog({ open, onClose }) {
  const { activeProfile } = useTenant();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!open) return;
    /** @param {KeyboardEvent} e */
    function onKeyDown(e) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const [type, setType] = useState('send_email');
  const [queue, setQueue] = useState('emails');
  const [priority, setPriority] = useState('normal');
  const [maxAttempts, setMaxAttempts] = useState('3');
  const [durationMs, setDurationMs] = useState('250');
  const [failureRate, setFailureRate] = useState('0');
  const [extraJson, setExtraJson] = useState('{"to": "demo@flowforge.dev"}');
  const [parseError, setParseError] = useState('');

  const submitMutation = useMutation({
    mutationFn: async () => {
      setParseError('');
      let parsedExtra = {};
      try {
        parsedExtra = extraJson.trim() ? JSON.parse(extraJson) : {};
      } catch {
        throw new Error('Payload must be valid JSON object');
      }
      return apiFetch('/jobs', {
        method: 'POST',
        apiKey: activeProfile.apiKey,
        body: {
          type,
          queue: queue.trim() || 'default',
          priority,
          max_attempts: Number(maxAttempts) || 3,
          payload: {
            ...parsedExtra,
            durationMs: Number(durationMs) || 0,
            failureRate: Number(failureRate) || 0,
          },
        },
      });
    },
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: ['jobs-list'] });
      void queryClient.invalidateQueries({ queryKey: ['overview-stats'] });
      toast({
        title: 'Job enqueued',
        description: `${type} (${priority}) queued${data?.id ? ` · ${String(data.id).slice(0, 8)}…` : ''}`,
        variant: 'success',
      });
      onClose();
    },
    onError: (err) => {
      toast({
        title: 'Failed to submit job',
        description: err.message,
        variant: 'error',
      });
    },
  });

  if (!open) return null;

  return (
    <div
      className="animate-ff-fade fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="submit-job-dialog-title"
        className="animate-ff-modal w-full max-w-md rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
          <h3 id="submit-job-dialog-title" className="text-sm font-semibold">
            Submit Test Job
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-4 text-xs">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--text-secondary)]">Type</label>
              <select
                value={type}
                onChange={(e) => setType(e.target.value)}
                className="h-8 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs"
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
              <label className="text-[11px] font-medium text-[var(--text-secondary)]">Priority</label>
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
                className="h-8 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs"
              >
                <option value="high">high</option>
                <option value="normal">normal</option>
                <option value="low">low</option>
              </select>
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--text-secondary)]">Max Attempts</label>
              <Input type="number" min="1" max="20" value={maxAttempts} onChange={(e) => setMaxAttempts(e.target.value)} />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--text-secondary)]">Duration (ms)</label>
              <Input type="number" min="0" value={durationMs} onChange={(e) => setDurationMs(e.target.value)} />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--text-secondary)]">Failure Rate (0..1)</label>
              <Input type="number" min="0" max="1" step="0.1" value={failureRate} onChange={(e) => setFailureRate(e.target.value)} />
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-medium text-[var(--text-secondary)]">Custom Payload JSON</label>
            <textarea
              rows={3}
              value={extraJson}
              onChange={(e) => setExtraJson(e.target.value)}
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-[11px]"
            />
          </div>

          {(parseError || submitMutation.isError) && (
            <p className="text-rose-500">{parseError || submitMutation.error.message}</p>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-[var(--border-subtle)] px-4 py-3">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" disabled={submitMutation.isPending} onClick={() => submitMutation.mutate()}>
            {submitMutation.isPending ? 'Submitting…' : 'Submit Job'}
          </Button>
        </div>
      </div>
    </div>
  );
}
