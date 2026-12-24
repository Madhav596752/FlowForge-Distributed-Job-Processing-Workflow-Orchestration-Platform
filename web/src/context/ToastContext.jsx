import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { cn } from '../lib/utils.js';

const ToastContext = createContext(null);

let nextToastId = 1;

/**
 * Global toast notification provider with accessible live region.
 * @param {{ children: React.ReactNode }} props
 */
export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState(
    /** @type {Array<{ id: number, title: string, description?: string, variant: 'success' | 'error' | 'info' }>} */ ([]),
  );

  const dismiss = useCallback((id) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const toast = useCallback(
    ({ title, description, variant = 'info', durationMs = 4000 }) => {
      const id = nextToastId++;
      setToasts((prev) => [...prev.slice(-3), { id, title, description, variant }]);
      if (durationMs > 0) {
        setTimeout(() => {
          setToasts((prev) => prev.filter((t) => t.id !== id));
        }, durationMs);
      }
      return id;
    },
    [],
  );

  const value = useMemo(() => ({ toast, dismiss }), [toast, dismiss]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        aria-live="polite"
        aria-label="Notifications"
        className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-full max-w-sm flex-col gap-2 px-4 sm:px-0"
      >
        {toasts.map((t) => {
          const Icon =
            t.variant === 'success' ? CheckCircle2 : t.variant === 'error' ? AlertCircle : Info;
          return (
            <div
              key={t.id}
              role="status"
              className={cn(
                'animate-ff-toast pointer-events-auto flex items-start gap-2.5 rounded-lg border bg-[var(--bg-surface)] p-3 shadow-lg',
                t.variant === 'success' && 'border-emerald-500/30',
                t.variant === 'error' && 'border-rose-500/30',
                t.variant === 'info' && 'border-[var(--border-subtle)]',
              )}
            >
              <Icon
                className={cn(
                  'mt-0.5 h-4 w-4 shrink-0',
                  t.variant === 'success' && 'text-emerald-600 dark:text-emerald-400',
                  t.variant === 'error' && 'text-rose-600 dark:text-rose-400',
                  t.variant === 'info' && 'text-[var(--accent)]',
                )}
              />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-[var(--text-primary)]">{t.title}</p>
                {t.description && (
                  <p className="mt-0.5 break-words text-[11px] text-[var(--text-secondary)]">
                    {t.description}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => dismiss(t.id)}
                aria-label="Dismiss notification"
                className="rounded p-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used within ToastProvider');
  return ctx;
}
