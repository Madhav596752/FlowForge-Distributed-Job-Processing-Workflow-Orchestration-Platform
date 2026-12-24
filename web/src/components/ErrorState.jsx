import { AlertTriangle, RotateCw } from 'lucide-react';
import { cn } from '../lib/utils.js';
import { Button } from './ui/button.jsx';

/**
 * Operational error banner/state with error code and retry action.
 * @param {{
 *   title?: string,
 *   error: Error & { code?: string },
 *   onRetry?: () => void,
 *   className?: string,
 * }} props
 */
export function ErrorState({ title = 'Failed to load data', error, onRetry, className }) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center rounded-lg border border-rose-500/30 bg-rose-500/5 px-6 py-10 text-center',
        className,
      )}
    >
      <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-rose-500/10 text-rose-500">
        <AlertTriangle className="h-4 w-4" />
      </div>
      <div className="mt-3 flex items-center gap-2">
        <h3 className="text-sm font-medium text-[var(--text-primary)]">{title}</h3>
        {error?.code && (
          <span className="rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] text-rose-500">
            {error.code}
          </span>
        )}
      </div>
      <p className="mt-1 max-w-md text-xs text-[var(--text-secondary)]">{error?.message || 'Unexpected error'}</p>
      {onRetry && (
        <Button variant="secondary" size="sm" className="mt-4" onClick={onRetry}>
          <RotateCw className="h-3.5 w-3.5" />
          Retry
        </Button>
      )}
    </div>
  );
}
