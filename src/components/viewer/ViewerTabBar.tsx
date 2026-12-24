import { useRef } from 'react';
import { FileText, Lock, Plus, X } from 'lucide-react';
import type { ViewerTabSession } from '../../lib/types';

interface ViewerTabBarProps {
  tabs: ViewerTabSession[];
  activeTabId: string | null;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onOpenNewTab: () => void;
}

export function ViewerTabBar({
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onOpenNewTab,
}: ViewerTabBarProps) {
  const stripRef = useRef<HTMLDivElement | null>(null);

  if (tabs.length === 0) return null;

  return (
    <div className="shrink-0 flex items-center bg-slate-100/90 dark:bg-zinc-950 border-b border-slate-200 dark:border-zinc-800 px-2 pt-1.5 gap-1 select-none">
      <div
        ref={stripRef}
        role="tablist"
        aria-label="Open PDF tabs"
        onWheel={(e) => {
          if (stripRef.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            stripRef.current.scrollLeft += e.deltaY;
          }
        }}
        className="flex-1 flex items-center gap-1 overflow-x-auto no-scrollbar min-w-0"
      >
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          const fileName =
            tab.doc?.fileName ?? tab.path.split(/[\\/]/).pop() ?? tab.path;
          const isDirty = Boolean(tab.formDraft?.dirty);
          const isLocked = Boolean(tab.doc?.isEncrypted);

          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={isActive}
              title={tab.path}
              onMouseDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onCloseTab(tab.id);
                }
              }}
              className={`group flex items-center gap-1.5 max-w-[220px] min-w-[110px] pl-2.5 pr-1.5 py-1.5 rounded-t-lg text-xs border border-b-0 transition-colors cursor-pointer shrink-0 ${
                isActive
                  ? 'bg-white dark:bg-zinc-900 text-slate-900 dark:text-zinc-100 border-slate-200 dark:border-zinc-800 font-semibold -mb-px z-10'
                  : 'bg-slate-200/60 dark:bg-zinc-900/50 text-slate-600 dark:text-zinc-400 border-transparent hover:bg-slate-200/90 dark:hover:bg-zinc-800/70'
              }`}
            >
              <button
                type="button"
                onClick={() => onSelectTab(tab.id)}
                className="flex items-center gap-1.5 flex-1 min-w-0 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/60 rounded-xs"
              >
                {isLocked ? (
                  <Lock className="w-3 h-3 shrink-0 text-amber-500" />
                ) : (
                  <FileText
                    className={`w-3 h-3 shrink-0 ${
                      isActive
                        ? 'text-rose-600 dark:text-rose-400'
                        : 'text-slate-400 dark:text-zinc-500'
                    }`}
                  />
                )}
                <span className="truncate">{fileName}</span>
                {isDirty && (
                  <span
                    title="Unsaved form edits"
                    className="w-1.5 h-1.5 rounded-full bg-rose-500 shrink-0"
                  />
                )}
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(tab.id);
                }}
                aria-label={`Close ${fileName}`}
                title="Close tab (Ctrl+W)"
                className="p-0.5 rounded text-slate-400 hover:text-slate-800 dark:hover:text-zinc-100 hover:bg-slate-200/80 dark:hover:bg-zinc-700/80 shrink-0"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          );
        })}
      </div>

      <button
        type="button"
        onClick={onOpenNewTab}
        aria-label="Open PDF in new tab"
        title="Open PDF in new tab (Ctrl+O)"
        className="mb-1 p-1.5 rounded-md text-slate-500 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-100 hover:bg-slate-200/80 dark:hover:bg-zinc-800 shrink-0"
      >
        <Plus className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}
