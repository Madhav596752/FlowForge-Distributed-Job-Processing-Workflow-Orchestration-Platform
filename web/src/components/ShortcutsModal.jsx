import { Keyboard, X } from 'lucide-react';

const SHORTCUT_GROUPS = [
  {
    title: 'Navigation',
    items: [
      { keys: ['G', 'O'], label: 'Go to Overview' },
      { keys: ['G', 'J'], label: 'Go to Jobs' },
      { keys: ['G', 'F'], label: 'Go to Workflows (DAG)' },
      { keys: ['G', 'S'], label: 'Go to Schedules' },
      { keys: ['G', 'D'], label: 'Go to Dead Letter Queue' },
      { keys: ['G', 'W'], label: 'Go to Workers' },
      { keys: ['G', 'K'], label: 'Go to API Keys & Audit' },
    ],
  },
  {
    title: 'Actions',
    items: [
      { keys: ['C'], label: 'Submit Test Job' },
      { keys: ['T'], label: 'Toggle Light / Dark theme' },
      { keys: ['?'], label: 'Toggle this shortcuts dialog' },
      { keys: ['Esc'], label: 'Close open modal or menu' },
    ],
  },
];

/**
 * Accessible keyboard shortcuts cheat-sheet modal.
 * @param {{ open: boolean, onClose: () => void }} props
 */
export function ShortcutsModal({ open, onClose }) {
  if (!open) return null;

  return (
    <div
      className="animate-ff-fade fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-dialog-title"
        className="animate-ff-modal w-full max-w-md rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="flex items-center gap-2">
            <Keyboard className="h-4 w-4 text-[var(--accent)]" />
            <h3 id="shortcuts-dialog-title" className="text-sm font-semibold">
              Keyboard Shortcuts
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close shortcuts dialog"
            className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 gap-5 p-4 sm:grid-cols-2">
          {SHORTCUT_GROUPS.map((group) => (
            <div key={group.title} className="space-y-2">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                {group.title}
              </p>
              <ul className="space-y-1.5">
                {group.items.map((item) => (
                  <li key={item.label} className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-[var(--text-secondary)]">{item.label}</span>
                    <span className="flex items-center gap-1">
                      {item.keys.map((k) => (
                        <kbd
                          key={k}
                          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-muted)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--text-primary)]"
                        >
                          {k}
                        </kbd>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
