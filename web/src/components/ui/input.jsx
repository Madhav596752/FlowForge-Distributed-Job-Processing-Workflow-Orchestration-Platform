import { cn } from '../../lib/utils.js';

/** @param {React.InputHTMLAttributes<HTMLInputElement>} props */
export function Input({ className, ...props }) {
  return (
    <input
      className={cn(
        'flex h-8 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50',
        className,
      )}
      {...props}
    />
  );
}
