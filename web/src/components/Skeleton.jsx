import { cn } from '../lib/utils.js';

/**
 * Shimmer skeleton block.
 * @param {{ className?: string }} props
 */
export function Skeleton({ className }) {
  return <div className={cn('animate-pulse rounded-md bg-[var(--bg-muted)]', className)} />;
}

/**
 * Skeleton rows for DataTable loading states.
 * @param {{ rows?: number, cols?: number }} props
 */
export function TableSkeleton({ rows = 5, cols = 5 }) {
  return (
    <div className="divide-y divide-[var(--border-subtle)]">
      {Array.from({ length: rows }).map((_, r) => (
        <div key={r} className="flex items-center gap-4 px-4 py-2.5">
          {Array.from({ length: cols }).map((__, c) => (
            <Skeleton key={c} className={cn('h-4', c === 0 ? 'w-32' : 'flex-1')} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function StatCardSkeleton() {
  return (
    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2">
      <Skeleton className="h-3 w-20" />
      <Skeleton className="h-6 w-16" />
    </div>
  );
}
