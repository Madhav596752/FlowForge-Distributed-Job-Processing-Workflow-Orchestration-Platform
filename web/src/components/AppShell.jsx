import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  AlertOctagon,
  CalendarClock,
  Check,
  ChevronDown,
  Cpu,
  GitFork,
  KeyRound,
  Keyboard,
  Layers,
  Menu,
  Moon,
  Plus,
  Sun,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { useTenant } from '../context/TenantContext.jsx';
import { useTheme } from '../context/ThemeContext.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts.js';
import { cn } from '../lib/utils.js';
import { ShortcutsModal } from './ShortcutsModal.jsx';
import { SubmitJobDialog } from './SubmitJobDialog.jsx';
import { Button } from './ui/button.jsx';
import { Input } from './ui/input.jsx';

const NAV_ITEMS = [
  { to: '/', label: 'Overview', icon: Activity },
  { to: '/jobs', label: 'Jobs', icon: Layers },
  { to: '/workflows', label: 'Workflows', icon: GitFork },
  { to: '/schedules', label: 'Schedules', icon: CalendarClock },
  { to: '/dlq', label: 'Dead Letter', icon: AlertOctagon },
  { to: '/workers', label: 'Workers', icon: Cpu },
  { to: '/settings', label: 'API Keys & Audit', icon: KeyRound },
];

async function fetchReadiness() {
  const res = await fetch('/api/ready');
  if (res.status !== 200 && res.status !== 503) throw new Error(`API ${res.status}`);
  return await res.json();
}

/** @param {{ children: React.ReactNode }} props */
export function AppShell({ children }) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [quickSubmitOpen, setQuickSubmitOpen] = useState(false);
  const [newLabel, setNewLabel] = useState('');
  const [newKey, setNewKey] = useState('');
  const switcherRef = useRef(/** @type {HTMLDivElement | null} */ (null));

  const location = useLocation();
  const { theme, toggleTheme } = useTheme();
  const { toast } = useToast();
  const { profiles, activeProfile, selectProfile, upsertProfile } = useTenant();

  useKeyboardShortcuts({
    onOpenSubmit: () => setQuickSubmitOpen(true),
    onToggleHelp: () => setShortcutsOpen((v) => !v),
    onToggleTheme: toggleTheme,
    onEscape: () => {
      setMobileOpen(false);
      setSwitcherOpen(false);
      setShortcutsOpen(false);
      setQuickSubmitOpen(false);
    },
  });

  useEffect(() => {
    if (!switcherOpen) return;
    /** @param {MouseEvent} e */
    function handleOutsideClick(e) {
      if (switcherRef.current && e.target instanceof Node && !switcherRef.current.contains(e.target)) {
        setSwitcherOpen(false);
      }
    }
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [switcherOpen]);

  const readiness = useQuery({
    queryKey: ['readiness'],
    queryFn: fetchReadiness,
    refetchInterval: 5_000,
    retry: false,
  });

  const currentNav = NAV_ITEMS.find((n) => n.to === location.pathname) ?? NAV_ITEMS[0];

  /** @param {React.FormEvent} e */
  const handleSaveProfile = (e) => {
    e.preventDefault();
    if (!newKey.trim()) return;
    const savedLabel = newLabel.trim() || activeProfile.label;
    upsertProfile({
      id: !newLabel.trim() ? activeProfile.id : undefined,
      label: savedLabel,
      apiKey: newKey.trim(),
    });
    toast({
      title: 'API key saved',
      description: `Active tenant set to "${savedLabel}".`,
      variant: 'success',
    });
    setNewLabel('');
    setNewKey('');
    setSwitcherOpen(false);
  };

  const renderSidebarContent = (isMobile = false) => (
    <div className="flex h-full flex-col justify-between">
      <div>
        <div className="flex h-12 items-center gap-2.5 border-b border-[var(--border-subtle)] px-4">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 32 32"
            fill="none"
            className="h-6 w-6 shrink-0"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id="ff-shell-grad" x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#6366f1" />
                <stop offset="100%" stopColor="#4338ca" />
              </linearGradient>
            </defs>
            <rect width="32" height="32" rx="8" fill="url(#ff-shell-grad)" />
            <path
              d="M17.5 6.5L9.5 17.5H15.5L14.5 25.5L22.5 14.5H16.5L17.5 6.5Z"
              fill="#ffffff"
              stroke="#ffffff"
              strokeWidth="1.2"
              strokeLinejoin="round"
            />
          </svg>
          <span className="text-sm font-semibold tracking-tight">FlowForge</span>
          {isMobile ? (
            <button
              type="button"
              onClick={() => setMobileOpen(false)}
              className="ml-auto rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)]"
              aria-label="Close navigation"
            >
              <X className="h-4 w-4" />
            </button>
          ) : (
            <span className="ml-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-muted)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
              v0.1
            </span>
          )}
        </div>

        <nav aria-label="Primary navigation" className="space-y-0.5 p-2.5">
          {NAV_ITEMS.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              onClick={() => setMobileOpen(false)}
              className={({ isActive }) =>
                cn(
                  'flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                  isActive
                    ? 'bg-[var(--bg-muted)] text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-muted)]/60 hover:text-[var(--text-primary)]',
                )
              }
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </NavLink>
          ))}
        </nav>
      </div>

      <div className="space-y-2 border-t border-[var(--border-subtle)] p-3">
        <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-muted)]/50 px-2.5 py-2">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-medium text-[var(--text-secondary)]">Cluster Status</span>
            <span className="flex items-center gap-1.5 font-mono text-[11px]">
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  readiness.data?.ready ? 'bg-emerald-500' : 'bg-rose-500',
                )}
              />
              {readiness.isPending ? 'checking' : readiness.data?.ready ? 'healthy' : 'degraded'}
            </span>
          </div>
          {readiness.data?.checks && (
            <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-[var(--text-secondary)]">
              <span>PG {readiness.data.checks.postgres?.latencyMs ?? '-'}ms</span>
              <span>Redis {readiness.data.checks.redis?.latencyMs ?? '-'}ms</span>
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => setShortcutsOpen(true)}
          className="flex w-full items-center justify-between rounded-md px-2 py-1 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)]"
        >
          <span className="flex items-center gap-1.5">
            <Keyboard className="h-3 w-3" />
            Shortcuts
          </span>
          <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--bg-muted)] px-1.5 py-0.5 font-mono text-[10px]">
            ?
          </kbd>
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[70] focus:rounded-md focus:bg-[var(--accent)] focus:px-3 focus:py-1.5 focus:text-xs focus:font-medium focus:text-white"
      >
        Skip to main content
      </a>
      {/* Desktop Sidebar */}
      <aside className="hidden w-56 shrink-0 border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] md:block">
        {renderSidebarContent(false)}
      </aside>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <div className="fixed inset-0 bg-black/50" onClick={() => setMobileOpen(false)} />
          <aside className="relative z-10 w-60 border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {renderSidebarContent(true)}
          </aside>
        </div>
      )}

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-12 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 px-4 backdrop-blur-sm">
          <div className="flex items-center gap-2.5">
            <button
              onClick={() => setMobileOpen(true)}
              className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] md:hidden"
              aria-label="Open navigation"
            >
              <Menu className="h-4 w-4" />
            </button>
            <h1 className="text-xs font-semibold tracking-tight">{currentNav?.label}</h1>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2">
            {/* Tenant / API Key Switcher */}
            <div className="relative" ref={switcherRef}>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setSwitcherOpen((v) => !v)}
                className="font-mono"
                aria-expanded={switcherOpen}
                aria-haspopup="true"
                aria-label="Switch tenant or API key"
                data-testid="tenant-switcher"
              >
                <KeyRound className="h-3 w-3 shrink-0 text-[var(--text-secondary)]" />
                <span className="max-w-[90px] truncate sm:max-w-none">{activeProfile.label}</span>
                <span
                  className={cn(
                    'h-1.5 w-1.5 shrink-0 rounded-full',
                    activeProfile.apiKey ? 'bg-emerald-500' : 'bg-amber-500',
                  )}
                />
                <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-secondary)]" />
              </Button>

              {switcherOpen && (
                <div className="animate-ff-modal absolute right-0 mt-1.5 w-72 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 shadow-lg">
                  <p className="text-[11px] font-medium text-[var(--text-secondary)]">Tenant & API Key</p>
                  <div className="mt-2 space-y-1">
                    {profiles.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          selectProfile(p.id);
                          setSwitcherOpen(false);
                        }}
                        className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs hover:bg-[var(--bg-muted)]"
                      >
                        <span className="font-medium">{p.label}</span>
                        <span className="flex items-center gap-1.5 font-mono text-[10px] text-[var(--text-secondary)]">
                          {p.apiKey ? `${p.apiKey.slice(0, 10)}…` : 'no key'}
                          {p.id === activeProfile.id && <Check className="h-3 w-3 text-emerald-500" />}
                        </span>
                      </button>
                    ))}
                  </div>

                  <form onSubmit={handleSaveProfile} className="mt-3 space-y-2 border-t border-[var(--border-subtle)] pt-3">
                    <Input
                      placeholder={`Tenant label (default: ${activeProfile.label})`}
                      value={newLabel}
                      onChange={(e) => setNewLabel(e.target.value)}
                    />
                    <Input
                      type="password"
                      placeholder="Paste ff_... API key"
                      value={newKey}
                      onChange={(e) => setNewKey(e.target.value)}
                    />
                    <Button type="submit" variant="primary" size="sm" className="w-full">
                      <Plus className="h-3 w-3" />
                      Save & Activate Key
                    </Button>
                  </form>
                </div>
              )}
            </div>

            {/* Shortcuts Help */}
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setShortcutsOpen(true)}
              aria-label="Keyboard shortcuts"
              title="Keyboard shortcuts (?)"
              className="hidden sm:inline-flex"
            >
              <Keyboard className="h-4 w-4" />
            </Button>

            {/* Theme Toggle */}
            <Button
              variant="ghost"
              size="icon"
              onClick={toggleTheme}
              aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
              title={`Toggle theme (T)`}
              data-testid="theme-toggle"
            >
              {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </Button>
          </div>
        </header>

        <main id="main-content" className="mx-auto w-full max-w-6xl flex-1 p-4 md:p-6">
          {children}
        </main>
      </div>

      <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      <SubmitJobDialog open={quickSubmitOpen} onClose={() => setQuickSubmitOpen(false)} />
    </div>
  );
}
