import { cn } from '../lib/utils.js';

const STATUS_STYLES = {
  PENDING: {
    pill: 'bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/25',
    dot: 'bg-sky-500',
    label: 'Pending',
  },
  QUEUED: {
    pill: 'bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/25',
    dot: 'bg-sky-500',
    label: 'Queued',
  },
  RUNNING: {
    pill: 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-400 border-indigo-500/25',
    dot: 'bg-indigo-500 animate-pulse',
    label: 'Running',
  },
  RETRY_WAIT: {
    pill: 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/25',
    dot: 'bg-amber-500',
    label: 'Retry Wait',
  },
  COMPLETED: {
    pill: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/25',
    dot: 'bg-emerald-500',
    label: 'Succeeded',
  },
  SUCCEEDED: {
    pill: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/25',
    dot: 'bg-emerald-500',
    label: 'Succeeded',
  },
  FAILED: {
    pill: 'bg-orange-500/10 text-orange-700 dark:text-orange-400 border-orange-500/25',
    dot: 'bg-orange-500',
    label: 'Failed',
  },
  TIMED_OUT: {
    pill: 'bg-orange-500/10 text-orange-700 dark:text-orange-400 border-orange-500/25',
    dot: 'bg-orange-500',
    label: 'Timed Out',
  },
  LEASE_EXPIRED: {
    pill: 'bg-orange-500/10 text-orange-700 dark:text-orange-400 border-orange-500/25',
    dot: 'bg-orange-500',
    label: 'Lease Expired',
  },
  DEAD_LETTER: {
    pill: 'bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/25',
    dot: 'bg-rose-500',
    label: 'Dead',
  },
  CANCELLED: {
    pill: 'bg-zinc-500/10 text-zinc-700 dark:text-zinc-400 border-zinc-500/25',
    dot: 'bg-zinc-500',
    label: 'Cancelled',
  },
};

/**
 * Semantic status pill with indicator dot.
 * @param {{ status: string, className?: string }} props
 */
export function StatusBadge({ status, className }) {
  const cfg = STATUS_STYLES[status] ?? STATUS_STYLES.CANCELLED;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4',
        cfg.pill,
        className,
      )}
    >
      <span className={cn('h-1.5 w-1.5 rounded-full', cfg.dot)} />
      {cfg.label}
    </span>
  );
}
