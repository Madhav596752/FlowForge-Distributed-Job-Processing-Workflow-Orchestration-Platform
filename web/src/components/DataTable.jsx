import { cn } from '../lib/utils.js';
import { EmptyState } from './EmptyState.jsx';
import { TableSkeleton } from './Skeleton.jsx';

/**
 * Dense Linear/Vercel-style DataTable with built-in loading and empty states.
 * @template T
 * @param {{
 *   columns: Array<{ key: string, header: string, className?: string, render: (row: T) => React.ReactNode }>,
 *   rows: T[],
 *   getRowKey: (row: T) => string,
 *   isLoading?: boolean,
 *   emptyTitle?: string,
 *   emptyDescription?: string,
 *   onRowClick?: (row: T) => void,
 * }} props
 */
export function DataTable({
  columns,
  rows,
  getRowKey,
  isLoading = false,
  emptyTitle = 'No records found',
  emptyDescription = 'Items will appear here once created.',
  onRowClick,
}) {
  if (isLoading) {
    return <TableSkeleton rows={5} cols={columns.length} />;
  }

  if (!rows || rows.length === 0) {
    return <EmptyState title={emptyTitle} description={emptyDescription} />;
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-muted)]/60 text-[11px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            {columns.map((col) => (
              <th key={col.key} className={cn('px-4 py-2.5 whitespace-nowrap', col.className)}>
                {col.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--border-subtle)]">
          {rows.map((row) => (
            <tr
              key={getRowKey(row)}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
              className={cn(
                'transition-colors hover:bg-[var(--bg-muted)]/50',
                onRowClick && 'cursor-pointer',
              )}
            >
              {columns.map((col) => (
                <td key={col.key} className={cn('px-4 py-2.5 whitespace-nowrap', col.className)}>
                  {col.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
