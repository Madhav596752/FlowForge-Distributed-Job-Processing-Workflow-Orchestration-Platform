import { cn } from '../../lib/utils.js';

/** @param {React.HTMLAttributes<HTMLDivElement>} props */
export function Card({ className, ...props }) {
  return (
    <div
      className={cn(
        'rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)]',
        className,
      )}
      {...props}
    />
  );
}

/** @param {React.HTMLAttributes<HTMLDivElement>} props */
export function CardHeader({ className, ...props }) {
  return <div className={cn('flex items-center justify-between px-4 py-3 border-b border-[var(--border-subtle)]', className)} {...props} />;
}

/** @param {React.HTMLAttributes<HTMLDivElement>} props */
export function CardContent({ className, ...props }) {
  return <div className={cn('p-4', className)} {...props} />;
}
