import { Clock, FolderOpen, FolderPlus, Star } from 'lucide-react';
import { useAppStore } from '../../stores/appStore';

export function BrowserShell() {
  const activeView = useAppStore((s) => s.activeView);
  const selectedFolder = useAppStore((s) => s.selectedFolder);
  const promptLinkFolder = useAppStore((s) => s.promptLinkFolder);

  const heading =
    activeView === 'recents'
      ? 'Recent PDFs'
      : activeView === 'favorites'
        ? 'Favorites'
        : selectedFolder || 'Linked Folder';

  const Icon =
    activeView === 'recents'
      ? Clock
      : activeView === 'favorites'
        ? Star
        : FolderOpen;

  return (
    <div className="max-w-5xl mx-auto px-6 py-8">
      <div className="flex items-center justify-between gap-4 mb-6">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-lg bg-slate-200/80 dark:bg-zinc-800 flex items-center justify-center text-slate-700 dark:text-zinc-200 shrink-0">
            <Icon className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <h1 className="text-lg font-bold text-slate-900 dark:text-zinc-100 truncate">
              {heading}
            </h1>
            <p className="text-xs text-slate-500 dark:text-zinc-400">
              SQLite FTS5 folder indexing, filesystem actions, and Quick Preview
              activate in Milestone 2.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={promptLinkFolder}
          className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 hover:border-rose-500/60 text-slate-700 dark:text-zinc-200 transition-colors shrink-0"
        >
          <FolderPlus className="w-3.5 h-3.5" />
          <span>Link Another Folder</span>
        </button>
      </div>

      <div className="p-10 rounded-xl border border-dashed border-slate-300 dark:border-zinc-800 bg-white/50 dark:bg-zinc-900/40 text-center text-xs text-slate-500 dark:text-zinc-400">
        {activeView === 'folder' && selectedFolder
          ? `Linked folder saved in local settings: ${selectedFolder}`
          : 'No indexed documents yet. Link a folder or drop a PDF anywhere to preview.'}
      </div>
    </div>
  );
}
