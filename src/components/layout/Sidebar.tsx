import {
  Clock,
  FolderOpen,
  FolderPlus,
  LayoutGrid,
  PanelLeftClose,
  PanelLeftOpen,
  ShieldCheck,
  Star,
  X,
} from 'lucide-react';
import { useAppStore } from '../../stores/appStore';

function folderBaseName(fullPath: string): string {
  const parts = fullPath.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || fullPath;
}

export function Sidebar() {
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const activeView = useAppStore((s) => s.activeView);
  const selectedFolder = useAppStore((s) => s.selectedFolder);
  const linkedFolders = useAppStore((s) => s.linkedFolders);
  const engineHealth = useAppStore((s) => s.engineHealth);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const navigate = useAppStore((s) => s.navigate);
  const promptLinkFolder = useAppStore((s) => s.promptLinkFolder);
  const unlinkFolder = useAppStore((s) => s.unlinkFolder);

  const navButtonClass = (active: boolean) =>
    `w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors ${
      active
        ? 'bg-rose-600 text-white shadow-xs'
        : 'text-slate-700 dark:text-zinc-300 hover:bg-slate-200/70 dark:hover:bg-zinc-800/80'
    }`;

  return (
    <aside
      className={`flex flex-col border-r border-slate-200 dark:border-zinc-800 bg-slate-100/80 dark:bg-zinc-900/90 select-none transition-all duration-150 ${
        sidebarCollapsed ? 'w-16' : 'w-56'
      }`}
    >
      {/* Brand header */}
      <div className="h-14 flex items-center justify-between px-3 border-b border-slate-200/80 dark:border-zinc-800">
        {!sidebarCollapsed && (
          <button
            type="button"
            onClick={() => navigate('hub')}
            className="flex items-center gap-2.5 text-left focus:outline-none"
          >
            <div className="w-7 h-7 rounded-lg bg-rose-600 text-white font-bold text-xs flex items-center justify-center shadow-xs">
              PDF
            </div>
            <span className="font-semibold tracking-tight text-slate-900 dark:text-zinc-100">
              LocalPDF
            </span>
          </button>
        )}
        <button
          type="button"
          onClick={toggleSidebar}
          title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          className="p-1.5 rounded-md text-slate-500 hover:text-slate-800 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-slate-200/70 dark:hover:bg-zinc-800 mx-auto"
        >
          {sidebarCollapsed ? (
            <PanelLeftOpen className="w-4 h-4" />
          ) : (
            <PanelLeftClose className="w-4 h-4" />
          )}
        </button>
      </div>

      {/* Primary views */}
      <nav className="p-2.5 space-y-1">
        <button
          type="button"
          onClick={() => navigate('hub')}
          title="Tool Hub"
          className={navButtonClass(
            activeView === 'hub' || activeView === 'tool'
          )}
        >
          <LayoutGrid className="w-4 h-4 shrink-0" />
          {!sidebarCollapsed && <span>Tool Hub</span>}
        </button>

        <button
          type="button"
          onClick={() => navigate('recents')}
          title="Recents"
          className={navButtonClass(activeView === 'recents')}
        >
          <Clock className="w-4 h-4 shrink-0" />
          {!sidebarCollapsed && <span>Recents</span>}
        </button>

        <button
          type="button"
          onClick={() => navigate('favorites')}
          title="Favorites"
          className={navButtonClass(activeView === 'favorites')}
        >
          <Star className="w-4 h-4 shrink-0" />
          {!sidebarCollapsed && <span>Favorites</span>}
        </button>
      </nav>

      {/* Linked folders section */}
      <div className="mt-2 px-2.5 flex-1 overflow-y-auto">
        {!sidebarCollapsed && (
          <div className="flex items-center justify-between px-2 py-1.5 text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-zinc-400">
            <span>Linked Folders</span>
            <button
              type="button"
              onClick={promptLinkFolder}
              title="Link a Windows folder"
              className="p-1 rounded hover:bg-slate-200 dark:hover:bg-zinc-800 text-slate-600 dark:text-zinc-300"
            >
              <FolderPlus className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {sidebarCollapsed ? (
          <button
            type="button"
            onClick={promptLinkFolder}
            title="Link a Windows folder"
            className="w-full flex items-center justify-center p-2 rounded-lg text-slate-600 dark:text-zinc-300 hover:bg-slate-200/70 dark:hover:bg-zinc-800"
          >
            <FolderPlus className="w-4 h-4" />
          </button>
        ) : linkedFolders.length === 0 ? (
          <button
            type="button"
            onClick={promptLinkFolder}
            className="mt-1 w-full text-left px-3 py-2.5 rounded-lg border border-dashed border-slate-300 dark:border-zinc-700 text-xs text-slate-500 dark:text-zinc-400 hover:border-rose-500 hover:text-rose-600 dark:hover:text-rose-400 transition-colors"
          >
            + Link Documents or Downloads folder
          </button>
        ) : (
          <ul className="mt-1 space-y-0.5">
            {linkedFolders.map((folder) => {
              const isActive =
                activeView === 'folder' && selectedFolder === folder;
              return (
                <li key={folder} className="group relative flex items-center">
                  <button
                    type="button"
                    onClick={() => navigate('folder', folder)}
                    title={folder}
                    className={`w-full flex items-center gap-2.5 pl-2.5 pr-7 py-1.5 rounded-lg text-sm truncate transition-colors ${
                      isActive
                        ? 'bg-slate-200/90 dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 font-medium'
                        : 'text-slate-600 dark:text-zinc-400 hover:bg-slate-200/60 dark:hover:bg-zinc-800/60'
                    }`}
                  >
                    <FolderOpen className="w-4 h-4 shrink-0 text-amber-500" />
                    <span className="truncate">{folderBaseName(folder)}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => unlinkFolder(folder)}
                    title="Unlink folder (files on disk are untouched)"
                    className="opacity-0 group-hover:opacity-100 absolute right-1.5 p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 transition-opacity"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Offline & Engine Status Footer */}
      <div className="p-2.5 border-t border-slate-200/80 dark:border-zinc-800">
        <div
          title={
            engineHealth
              ? `100% Offline • PDFium: ${engineHealth.pdfiumLoaded ? 'Ready' : 'Not loaded'} • Data: ${engineHealth.dataDir}`
              : 'Checking local PDF engine...'
          }
          className="flex items-center gap-2 px-2 py-1.5 rounded-md bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 text-xs"
        >
          <ShieldCheck className="w-4 h-4 shrink-0" />
          {!sidebarCollapsed && (
            <span className="truncate font-medium">
              100% Local •{' '}
              {engineHealth?.pdfiumLoaded ? 'PDFium Ready' : 'Offline Mode'}
            </span>
          )}
        </div>
      </div>
    </aside>
  );
}
