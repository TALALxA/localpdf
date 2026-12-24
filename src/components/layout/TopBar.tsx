import { useEffect, useRef } from 'react';
import { FileUp, Monitor, Moon, Search, Sun, X } from 'lucide-react';
import { pickPdfFiles } from '../../lib/ipc';
import type { ThemePreference } from '../../lib/types';
import { useAppStore } from '../../stores/appStore';

export function TopBar() {
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const searchQuery = useAppStore((s) => s.searchQuery);
  const setSearchQuery = useAppStore((s) => s.setSearchQuery);
  const openPdfInViewer = useAppStore((s) => s.openPdfInViewer);

  const searchInputRef = useRef<HTMLInputElement>(null);

  const openDialogBusyRef = useRef(false);

  useEffect(() => {
    const onKeyDown = async (e: KeyboardEvent) => {
      const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
      const lower = e.key.toLowerCase();
      const activeView = useAppStore.getState().activeView;

      // Always suppress WebView2's native browser find/print shortcuts even behind modals.
      if (mod && (e.code === 'KeyF' || lower === 'f')) {
        e.preventDefault();
        if (
          activeView !== 'viewer' &&
          !document.querySelector('[role="dialog"][aria-modal="true"]')
        ) {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        }
        return;
      }
      if (e.key === 'F3' && activeView !== 'viewer') {
        e.preventDefault();
        return;
      }
      if (mod && (e.code === 'KeyP' || lower === 'p') && activeView !== 'viewer') {
        e.preventDefault();
        return;
      }

      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;

      if (mod && (e.code === 'KeyK' || lower === 'k')) {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (
        mod &&
        (e.code === 'KeyO' || lower === 'o') &&
        activeView !== 'viewer' &&
        !e.repeat &&
        !openDialogBusyRef.current
      ) {
        e.preventDefault();
        openDialogBusyRef.current = true;
        try {
          const picked = await pickPdfFiles(false);
          if (picked[0]) {
            await openPdfInViewer(picked[0]);
          }
        } finally {
          openDialogBusyRef.current = false;
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [openPdfInViewer]);

  const handleOpenClick = async () => {
    const picked = await pickPdfFiles(false);
    if (picked[0]) {
      await openPdfInViewer(picked[0]);
    }
  };

  const themeOptions: { id: ThemePreference; label: string; icon: typeof Sun }[] =
    [
      { id: 'light', label: 'Light theme', icon: Sun },
      { id: 'dark', label: 'Dark theme', icon: Moon },
      { id: 'system', label: 'System theme', icon: Monitor },
    ];

  return (
    <header className="h-14 px-5 flex items-center justify-between gap-4 border-b border-slate-200 dark:border-zinc-800 bg-white/80 dark:bg-zinc-950/80 backdrop-blur-xs shrink-0">
      {/* Global Full-Text + Filename Search Input */}
      <div className="relative flex-1 max-w-md">
        <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 dark:text-zinc-500 pointer-events-none" />
        <input
          ref={searchInputRef}
          type="text"
          dir="auto"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              if (searchQuery) {
                setSearchQuery('');
              }
              searchInputRef.current?.blur();
            }
          }}
          placeholder="Search files and text (Ctrl+K)"
          className="w-full pl-9 pr-8 py-1.5 rounded-lg text-sm bg-slate-100 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-slate-900 dark:text-zinc-100 placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-rose-500/40 focus:border-rose-500 transition"
        />
        {searchQuery && (
          <button
            type="button"
            onClick={() => setSearchQuery('')}
            aria-label="Clear search"
            title="Clear search"
            className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {/* Right actions: Open PDF + Theme switcher */}
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          onClick={handleOpenClick}
          title="Open PDF (Ctrl+O)"
          className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-sm font-medium bg-rose-600 hover:bg-rose-700 text-white shadow-xs transition-colors"
        >
          <FileUp className="w-4 h-4" />
          <span>Open PDF</span>
        </button>

        <div
          role="radiogroup"
          aria-label="Color theme"
          className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800"
        >
          {themeOptions.map((opt) => {
            const Icon = opt.icon;
            const active = theme === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                aria-label={opt.label}
                onClick={() => setTheme(opt.id)}
                title={opt.label}
                className={`p-1.5 rounded-md transition-colors ${
                  active
                    ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-2xs'
                    : 'text-slate-500 dark:text-zinc-400 hover:text-slate-800 dark:hover:text-zinc-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
              </button>
            );
          })}
        </div>
      </div>
    </header>
  );
}
