import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  Clock,
  Combine,
  ExternalLink,
  Eye,
  EyeOff,
  FileDown,
  FilePenLine,
  FileText,
  FolderInput,
  FolderOpen,
  FolderPlus,
  LayoutGrid,
  LayoutPanelTop,
  List,
  Lock,
  Pencil,
  Scissors,
  Search,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import {
  browseFolder,
  clearRecents,
  createSubfolder,
  deleteToRecycleBin,
  listFavoritePdfs,
  listRecentPdfs,
  movePdfsToFolder,
  pickFolder,
  removeFromRecents,
  renameEntry,
  renderPdfPageBlobUrl,
  revealInExplorer,
  searchLibrary,
  toggleFavoritePdf,
} from '../../lib/ipc';
import type {
  IndexedPdfRecord,
  LibrarySearchHit,
  SubfolderEntry,
} from '../../lib/types';
import { useAppStore } from '../../stores/appStore';
import { formatFileSize, QuickPreviewPane } from './QuickPreviewPane';

/** Renders search snippets containing `«` and `»` match markers safely */
function HighlightedSnippet({ snippet }: { snippet: string }) {
  const parts = snippet.split(/(«[^»]*»)/g);
  return (
    <span>
      {parts.map((part, idx) => {
        if (part.startsWith('«') && part.endsWith('»')) {
          return (
            <mark
              key={idx}
              className="px-0.5 rounded-xs bg-amber-300/60 dark:bg-amber-500/30 text-slate-900 dark:text-amber-200 font-medium"
            >
              {part.slice(1, -1)}
            </mark>
          );
        }
        return <span key={idx}>{part}</span>;
      })}
    </span>
  );
}

function GridThumbnail({ file }: { file: IndexedPdfRecord }) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (file.isEncrypted || !file.isValid) {
      setUrl(null);
      return;
    }
    let cancelled = false;
    let activeUrl: string | null = null;

    renderPdfPageBlobUrl(file.path, 0, 220)
      .then((u) => {
        if (cancelled) {
          URL.revokeObjectURL(u);
          return;
        }
        activeUrl = u;
        setUrl(u);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (activeUrl) URL.revokeObjectURL(activeUrl);
    };
  }, [file.path, file.mtimeSecs, file.isEncrypted, file.isValid]);

  if (file.isEncrypted) {
    return <Lock className="w-7 h-7 text-amber-500" />;
  }
  if (!file.isValid) {
    return <AlertTriangle className="w-7 h-7 text-rose-500" />;
  }
  if (url) {
    return (
      <img
        src={url}
        alt={file.fileName}
        className="w-full h-full object-contain bg-white"
      />
    );
  }
  return <FileText className="w-8 h-8 text-rose-500/70" />;
}

export function BrowserShell() {
  const activeView = useAppStore((s) => s.activeView);
  const selectedFolder = useAppStore((s) => s.selectedFolder);
  const searchQuery = useAppStore((s) => s.searchQuery);
  const libraryRefreshTick = useAppStore((s) => s.libraryRefreshTick);
  const navigate = useAppStore((s) => s.navigate);
  const openPdfInViewer = useAppStore((s) => s.openPdfInViewer);
  const openTool = useAppStore((s) => s.openTool);
  const promptLinkFolder = useAppStore((s) => s.promptLinkFolder);
  const bumpLibraryRefresh = useAppStore((s) => s.bumpLibraryRefresh);

  const [subfolders, setSubfolders] = useState<SubfolderEntry[]>([]);
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [files, setFiles] = useState<IndexedPdfRecord[]>([]);
  const [searchHits, setSearchHits] = useState<LibrarySearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');
  const [showPreviewPane, setShowPreviewPane] = useState(true);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());

  // Lightweight inline dialogs for New Subfolder & Rename
  const [creatingSubfolder, setCreatingSubfolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renamingTarget, setRenamingTarget] = useState<{
    path: string;
    currentName: string;
  } | null>(null);
  const [renameValue, setRenameValue] = useState('');

  const loadContents = useCallback(async () => {
    setActionError(null);
    if (activeView === 'search') {
      const q = searchQuery.trim();
      if (!q) {
        setSearchHits([]);
        return;
      }
      setLoading(true);
      try {
        const hits = await searchLibrary(q);
        setSearchHits(hits);
      } catch (err) {
        setActionError(String(err));
      } finally {
        setLoading(false);
      }
      return;
    }

    setLoading(true);
    try {
      if (activeView === 'folder' && selectedFolder) {
        const res = await browseFolder(selectedFolder);
        setSubfolders(res.subfolders);
        setParentPath(res.parentPath);
        setFiles(res.files);
      } else if (activeView === 'recents') {
        setSubfolders([]);
        setParentPath(null);
        setFiles(await listRecentPdfs());
      } else if (activeView === 'favorites') {
        setSubfolders([]);
        setParentPath(null);
        setFiles(await listFavoritePdfs());
      }
    } catch (err) {
      setActionError(String(err));
    } finally {
      setLoading(false);
    }
  }, [activeView, selectedFolder, searchQuery]);

  useEffect(() => {
    const timer = setTimeout(
      () => {
        void loadContents();
      },
      activeView === 'search' ? 110 : 0
    );
    return () => clearTimeout(timer);
  }, [loadContents, libraryRefreshTick, activeView]);

  useEffect(() => {
    setSelectedPaths(new Set());
    setCreatingSubfolder(false);
    setRenamingTarget(null);
  }, [activeView, selectedFolder]);

  const displayedFiles = useMemo(() => {
    if (activeView === 'search') {
      return searchHits.map((h) => h.file);
    }
    return files;
  }, [activeView, files, searchHits]);

  const previewFile = useMemo(
    () => displayedFiles.find((f) => f.path === previewPath) ?? null,
    [displayedFiles, previewPath]
  );

  const toggleSelect = (path: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const handleToggleStar = async (e: React.MouseEvent, file: IndexedPdfRecord) => {
    e.stopPropagation();
    try {
      await toggleFavoritePdf(file.path);
      bumpLibraryRefresh();
    } catch (err) {
      setActionError(String(err));
    }
  };

  const handleCreateSubfolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFolder || !newFolderName.trim()) return;
    try {
      await createSubfolder(selectedFolder, newFolderName);
      setNewFolderName('');
      setCreatingSubfolder(false);
      bumpLibraryRefresh();
    } catch (err) {
      setActionError(String(err));
    }
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingTarget || !renameValue.trim()) return;
    try {
      const updatedPath = await renameEntry(renamingTarget.path, renameValue);
      if (previewPath === renamingTarget.path) {
        setPreviewPath(updatedPath);
      }
      setRenamingTarget(null);
      setRenameValue('');
      bumpLibraryRefresh();
    } catch (err) {
      setActionError(String(err));
    }
  };

  const handleMoveFiles = async (pathsToMove: string[]) => {
    if (pathsToMove.length === 0) return;
    const dest = await pickFolder('Move PDF(s) to Folder');
    if (!dest) return;
    try {
      await movePdfsToFolder(pathsToMove, dest);
      setSelectedPaths(new Set());
      bumpLibraryRefresh();
    } catch (err) {
      setActionError(String(err));
    }
  };

  const handleRecycleDelete = async (pathsToDelete: string[]) => {
    if (pathsToDelete.length === 0) return;
    try {
      await deleteToRecycleBin(pathsToDelete);
      if (previewPath && pathsToDelete.includes(previewPath)) {
        setPreviewPath(null);
      }
      setSelectedPaths(new Set());
      bumpLibraryRefresh();
    } catch (err) {
      setActionError(String(err));
    }
  };

  const handleRemoveFromRecents = async (pathsToRemove: string[]) => {
    if (pathsToRemove.length === 0) return;
    try {
      await removeFromRecents(pathsToRemove);
      if (previewPath && pathsToRemove.includes(previewPath)) {
        setPreviewPath(null);
      }
      setSelectedPaths(new Set());
      bumpLibraryRefresh();
    } catch (err) {
      setActionError(String(err));
    }
  };

  const handleClearRecents = async () => {
    try {
      await clearRecents();
      setPreviewPath(null);
      setSelectedPaths(new Set());
      bumpLibraryRefresh();
    } catch (err) {
      setActionError(String(err));
    }
  };

  const heading =
    activeView === 'recents'
      ? 'Recent PDFs'
      : activeView === 'favorites'
        ? 'Favorites'
        : activeView === 'search'
          ? `Search Results for "${searchQuery.trim()}"`
          : selectedFolder || 'Linked Folder';

  const HeaderIcon =
    activeView === 'recents'
      ? Clock
      : activeView === 'favorites'
        ? Star
        : activeView === 'search'
          ? Search
          : FolderOpen;

  const selectedArray = Array.from(selectedPaths);

  return (
    <div className="h-full flex overflow-hidden">
      {/* Main Browser Column */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* Folder / View Header Bar */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-zinc-800 bg-white/60 dark:bg-zinc-950/60 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            {activeView === 'folder' && parentPath && (
              <button
                type="button"
                onClick={() => navigate('folder', parentPath)}
                title={`Up to ${parentPath}`}
                className="p-1.5 rounded-lg bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-200 shrink-0"
              >
                <ArrowUp className="w-4 h-4" />
              </button>
            )}
            <div className="w-8 h-8 rounded-lg bg-slate-200/80 dark:bg-zinc-800 flex items-center justify-center text-slate-700 dark:text-zinc-200 shrink-0">
              <HeaderIcon className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h1
                className="text-sm font-bold text-slate-900 dark:text-zinc-100 truncate"
                title={heading}
              >
                {heading}
              </h1>
              <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                {activeView === 'search'
                  ? `${searchHits.length} match${searchHits.length === 1 ? '' : 'es'} across linked folders`
                  : `${subfolders.length > 0 ? `${subfolders.length} folder${subfolders.length === 1 ? '' : 's'} • ` : ''}${files.length} PDF${files.length === 1 ? '' : 's'}`}
              </p>
            </div>
          </div>

          {/* Right Toolbar Controls */}
          <div className="flex items-center gap-2 shrink-0">
            {activeView === 'recents' && files.length > 0 && (
              <button
                type="button"
                onClick={handleClearRecents}
                title="Clear recent files history (keeps all files on your PC)"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 hover:border-rose-500/60 text-slate-700 dark:text-zinc-200 transition-colors"
              >
                <X className="w-3.5 h-3.5" />
                <span>Clear Recents</span>
              </button>
            )}

            {activeView === 'folder' && selectedFolder && (
              <button
                type="button"
                onClick={() => {
                  setActionError(null);
                  setCreatingSubfolder((v) => !v);
                }}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 hover:border-rose-500/60 text-slate-700 dark:text-zinc-200 transition-colors"
              >
                <FolderPlus className="w-3.5 h-3.5" />
                <span>New Folder</span>
              </button>
            )}

            {activeView !== 'search' && (
              <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800">
                <button
                  type="button"
                  onClick={() => setViewMode('list')}
                  title="List view"
                  className={`p-1.5 rounded-md ${
                    viewMode === 'list'
                      ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-2xs'
                      : 'text-slate-500 dark:text-zinc-400'
                  }`}
                >
                  <List className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('grid')}
                  title="Thumbnail grid view"
                  className={`p-1.5 rounded-md ${
                    viewMode === 'grid'
                      ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-2xs'
                      : 'text-slate-500 dark:text-zinc-400'
                  }`}
                >
                  <LayoutGrid className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => setShowPreviewPane((v) => !v)}
              title="Toggle Quick Preview pane"
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                showPreviewPane
                  ? 'bg-rose-500/10 border-rose-500/30 text-rose-700 dark:text-rose-300'
                  : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-400'
              }`}
            >
              {showPreviewPane ? (
                <Eye className="w-3.5 h-3.5" />
              ) : (
                <EyeOff className="w-3.5 h-3.5" />
              )}
              <span>Preview</span>
            </button>
          </div>
        </div>

        {/* Inline Error Banner */}
        {actionError && (
          <div className="mx-5 mt-3 px-3.5 py-2 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between">
            <span>{actionError}</span>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="font-semibold ml-4"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Inline New Subfolder Form */}
        {creatingSubfolder && (
          <form
            onSubmit={handleCreateSubfolder}
            className="mx-5 mt-3 p-3 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 flex items-center gap-2"
          >
            <FolderPlus className="w-4 h-4 text-amber-500 shrink-0" />
            <input
              type="text"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder="Subfolder name"
              autoFocus
              className="flex-1 px-2.5 py-1 rounded text-xs bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 focus:outline-none focus:border-rose-500"
            />
            <button
              type="submit"
              className="px-3 py-1 rounded text-xs font-medium bg-rose-600 text-white"
            >
              Create
            </button>
            <button
              type="button"
              onClick={() => setCreatingSubfolder(false)}
              className="px-2.5 py-1 rounded text-xs text-slate-500"
            >
              Cancel
            </button>
          </form>
        )}

        {/* Inline Rename Form */}
        {renamingTarget && (
          <form
            onSubmit={handleRenameSubmit}
            className="mx-5 mt-3 p-3 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 flex items-center gap-2"
          >
            <Pencil className="w-4 h-4 text-rose-500 shrink-0" />
            <span className="text-xs text-slate-500 shrink-0">Rename to:</span>
            <input
              type="text"
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              autoFocus
              className="flex-1 px-2.5 py-1 rounded text-xs bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 focus:outline-none focus:border-rose-500"
            />
            <button
              type="submit"
              className="px-3 py-1 rounded text-xs font-medium bg-rose-600 text-white"
            >
              Save
            </button>
            <button
              type="button"
              onClick={() => setRenamingTarget(null)}
              className="px-2.5 py-1 rounded text-xs text-slate-500"
            >
              Cancel
            </button>
          </form>
        )}

        {/* Multi-Select Batch Action Strip */}
        {selectedArray.length > 0 && (
          <div className="mx-5 mt-3 px-3.5 py-2 rounded-lg bg-slate-900 dark:bg-zinc-800 text-white flex items-center justify-between gap-3 text-xs">
            <span className="font-medium">
              {selectedArray.length} PDF{selectedArray.length === 1 ? '' : 's'}{' '}
              selected
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => openTool('merge', selectedArray)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-white/10 hover:bg-white/20"
              >
                <Combine className="w-3.5 h-3.5" />
                <span>Merge</span>
              </button>
              <button
                type="button"
                onClick={() => openTool('compress', selectedArray)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-white/10 hover:bg-white/20"
              >
                <FileDown className="w-3.5 h-3.5" />
                <span>Compress</span>
              </button>
              <button
                type="button"
                onClick={() => handleMoveFiles(selectedArray)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-white/10 hover:bg-white/20"
              >
                <FolderInput className="w-3.5 h-3.5" />
                <span>Move</span>
              </button>
              {activeView === 'recents' ? (
                <button
                  type="button"
                  onClick={() => handleRemoveFromRecents(selectedArray)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-white/10 hover:bg-white/20"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Remove from Recents</span>
                </button>
              ) : activeView === 'folder' ? (
                <button
                  type="button"
                  onClick={() => handleRecycleDelete(selectedArray)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-rose-500/80 hover:bg-rose-600"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Recycle Bin</span>
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setSelectedPaths(new Set())}
                className="px-2 py-1 text-slate-300 hover:text-white"
              >
                Clear
              </button>
            </div>
          </div>
        )}

        {/* Main Content Scroll Area */}
        <div className="flex-1 overflow-y-auto p-5">
          {activeView === 'search' ? (
            /* Search Results */
            searchHits.length === 0 ? (
              <div className="p-12 text-center text-xs text-slate-500 dark:text-zinc-400">
                {loading
                  ? 'Searching...'
                  : 'No matching files or text found in your folders.'}
              </div>
            ) : (
              <div className="space-y-2">
                {searchHits.map((hit, i) => (
                  <div
                    key={`${hit.file.id}-${hit.matchedPage ?? 0}-${i}`}
                    onClick={() => setPreviewPath(hit.file.path)}
                    onDoubleClick={() =>
                      openPdfInViewer(hit.file.path, {
                        initialPage: hit.matchedPage ? hit.matchedPage - 1 : 0,
                        initialSearch: searchQuery.trim(),
                      })
                    }
                    className={`p-3.5 rounded-xl border transition-colors cursor-pointer ${
                      previewPath === hit.file.path
                        ? 'bg-rose-50/70 dark:bg-rose-950/20 border-rose-500/50'
                        : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <FileText className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
                        <span className="text-sm font-semibold text-slate-900 dark:text-zinc-100 truncate">
                          {hit.file.fileName}
                        </span>
                        {hit.matchedPage !== null && (
                          <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-rose-500/10 text-rose-700 dark:text-rose-300 shrink-0">
                            Page {hit.matchedPage}
                          </span>
                        )}
                        {hit.file.isEncrypted && (
                          <Lock className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void openPdfInViewer(hit.file.path, {
                            initialPage: hit.matchedPage
                              ? hit.matchedPage - 1
                              : 0,
                            initialSearch: searchQuery.trim(),
                          });
                        }}
                        className="px-2.5 py-1 rounded-md text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-rose-600 hover:text-white text-slate-700 dark:text-zinc-200 transition-colors shrink-0"
                      >
                        Open{hit.matchedPage ? ` p.${hit.matchedPage}` : ''}
                      </button>
                    </div>
                    <p className="mt-1.5 text-xs text-slate-600 dark:text-zinc-300 leading-relaxed">
                      <HighlightedSnippet snippet={hit.snippet} />
                    </p>
                    <p className="mt-1 text-[11px] text-slate-400 dark:text-zinc-500 truncate">
                      {hit.file.parentDir}
                    </p>
                  </div>
                ))}
              </div>
            )
          ) : subfolders.length === 0 && files.length === 0 ? (
            /* Empty State */
            <div className="p-12 rounded-xl border border-dashed border-slate-300 dark:border-zinc-800 bg-white/50 dark:bg-zinc-900/40 text-center">
              <p className="text-xs text-slate-500 dark:text-zinc-400">
                {loading
                  ? 'Loading PDFs...'
                  : activeView === 'favorites'
                    ? 'Star any PDF to pin it here for instant access.'
                    : activeView === 'recents'
                      ? 'Recently viewed PDFs will appear here.'
                      : 'No PDF files in this folder yet.'}
              </p>
              {activeView !== 'folder' && (
                <button
                  type="button"
                  onClick={promptLinkFolder}
                  className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-rose-600 text-white"
                >
                  <FolderPlus className="w-3.5 h-3.5" />
                  <span>Add Folder</span>
                </button>
              )}
            </div>
          ) : viewMode === 'grid' ? (
            /* Thumbnail Grid Mode */
            <div className="space-y-5">
              {subfolders.length > 0 && (
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
                  {subfolders.map((sub) => (
                    <div
                      key={sub.path}
                      onClick={() => navigate('folder', sub.path)}
                      className="group p-3 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 hover:border-amber-500/60 flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <FolderOpen className="w-5 h-5 text-amber-500 shrink-0" />
                        <span className="text-xs font-medium truncate">
                          {sub.name}
                        </span>
                      </div>
                      <button
                        type="button"
                        title="Rename folder"
                        onClick={(e) => {
                          e.stopPropagation();
                          setRenamingTarget({
                            path: sub.path,
                            currentName: sub.name,
                          });
                          setRenameValue(sub.name);
                        }}
                        className="opacity-0 group-hover:opacity-100 p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-400"
                      >
                        <Pencil className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
                {files.map((file) => {
                  const isSelected = selectedPaths.has(file.path);
                  const isPreview = previewPath === file.path;
                  return (
                    <div
                      key={file.path}
                      onClick={() => setPreviewPath(file.path)}
                      onDoubleClick={() => openPdfInViewer(file.path)}
                      className={`group rounded-xl p-3 border transition-all cursor-pointer flex flex-col ${
                        isPreview
                          ? 'bg-rose-50/70 dark:bg-rose-950/20 border-rose-500/60 shadow-xs'
                          : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700'
                      }`}
                    >
                      <div className="flex items-center justify-between mb-2">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelect(file.path)}
                          onClick={(e) => e.stopPropagation()}
                          className="rounded accent-rose-600"
                        />
                        <div className="flex items-center gap-0.5">
                          <button
                            type="button"
                            onClick={(e) => handleToggleStar(e, file)}
                            className={`p-1 rounded ${
                              file.isFavorite
                                ? 'text-amber-500'
                                : 'text-slate-300 dark:text-zinc-600 hover:text-amber-500'
                            }`}
                          >
                            <Star
                              className="w-3.5 h-3.5"
                              fill={file.isFavorite ? 'currentColor' : 'none'}
                            />
                          </button>
                          {activeView === 'recents' && (
                            <button
                              type="button"
                              title="Remove from Recents"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleRemoveFromRecents([file.path]);
                              }}
                              className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="aspect-[1/1.32] rounded-lg bg-slate-100 dark:bg-zinc-950 border border-slate-200/70 dark:border-zinc-800 flex items-center justify-center overflow-hidden mb-2.5">
                        <GridThumbnail file={file} />
                      </div>

                      <p
                        className="text-xs font-medium text-slate-900 dark:text-zinc-100 truncate"
                        title={file.fileName}
                      >
                        {file.fileName}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                        {formatFileSize(file.fileSize)}
                        {file.pageCount !== null ? ` • ${file.pageCount}p` : ''}
                      </p>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            /* Clean List Mode */
            <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden divide-y divide-slate-200/80 dark:divide-zinc-800">
              {/* Subfolder rows */}
              {subfolders.map((sub) => (
                <div
                  key={sub.path}
                  onClick={() => navigate('folder', sub.path)}
                  className="group px-4 py-2.5 flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-zinc-800/50 cursor-pointer"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <FolderOpen className="w-4 h-4 text-amber-500 shrink-0" />
                    <span className="text-xs font-semibold text-slate-800 dark:text-zinc-200 truncate">
                      {sub.name}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                    <button
                      type="button"
                      title="Rename subfolder"
                      onClick={(e) => {
                        e.stopPropagation();
                        setRenamingTarget({
                          path: sub.path,
                          currentName: sub.name,
                        });
                        setRenameValue(sub.name);
                      }}
                      className="p-1.5 rounded hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-500 dark:text-zinc-400"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      title="Show in File Explorer"
                      onClick={(e) => {
                        e.stopPropagation();
                        void revealInExplorer(sub.path);
                      }}
                      className="p-1.5 rounded hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-500 dark:text-zinc-400"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      title="Move subfolder to Recycle Bin"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleRecycleDelete([sub.path]);
                      }}
                      className="p-1.5 rounded hover:bg-rose-500/15 text-slate-500 hover:text-rose-600"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}

              {/* PDF file rows */}
              {files.map((file) => {
                const isSelected = selectedPaths.has(file.path);
                const isPreview = previewPath === file.path;
                return (
                  <div
                    key={file.path}
                    onClick={() => setPreviewPath(file.path)}
                    onDoubleClick={() => openPdfInViewer(file.path)}
                    className={`group px-4 py-2.5 flex items-center justify-between gap-3 cursor-pointer transition-colors ${
                      isPreview
                        ? 'bg-rose-50/70 dark:bg-rose-950/25'
                        : 'hover:bg-slate-50 dark:hover:bg-zinc-800/50'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggleSelect(file.path)}
                        onClick={(e) => e.stopPropagation()}
                        className="rounded accent-rose-600 shrink-0"
                      />
                      <button
                        type="button"
                        onClick={(e) => handleToggleStar(e, file)}
                        title={
                          file.isFavorite
                            ? 'Remove from Favorites'
                            : 'Add to Favorites'
                        }
                        className={`shrink-0 ${
                          file.isFavorite
                            ? 'text-amber-500'
                            : 'text-slate-300 dark:text-zinc-600 hover:text-amber-500'
                        }`}
                      >
                        <Star
                          className="w-4 h-4"
                          fill={file.isFavorite ? 'currentColor' : 'none'}
                        />
                      </button>

                      <FileText className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-medium text-slate-900 dark:text-zinc-100 truncate">
                            {file.fileName}
                          </span>
                          {file.isEncrypted && (
                            <span
                              title="Password-protected PDF"
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-500/10 text-amber-700 dark:text-amber-400"
                            >
                              <Lock className="w-2.5 h-2.5" />
                              Locked
                            </span>
                          )}
                          {!file.isValid && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-rose-500/10 text-rose-600 dark:text-rose-400">
                              Invalid PDF
                            </span>
                          )}
                        </div>
                        {activeView !== 'folder' && (
                          <p className="text-[11px] text-slate-400 dark:text-zinc-500 truncate">
                            {file.parentDir}
                          </p>
                        )}
                      </div>
                    </div>

                    {/* Metadata + Hover Quick Actions */}
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-[11px] text-slate-500 dark:text-zinc-400 tabular-nums hidden sm:inline">
                        {file.pageCount !== null
                          ? `${file.pageCount}p • `
                          : ''}
                        {formatFileSize(file.fileSize)}
                      </span>

                      <div
                        className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          title="Open in Viewer"
                          onClick={() => openPdfInViewer(file.path)}
                          className="p-1.5 rounded hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-600 dark:text-zinc-300"
                        >
                          <Eye className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          title="Edit PDF"
                          onClick={() => openTool('edit', [file.path])}
                          className="p-1.5 rounded hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-600 dark:text-zinc-300"
                        >
                          <FilePenLine className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          title="Organize Pages"
                          onClick={() => openTool('organize', [file.path])}
                          className="p-1.5 rounded hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-600 dark:text-zinc-300"
                        >
                          <LayoutPanelTop className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          title="Split PDF"
                          onClick={() => openTool('split', [file.path])}
                          className="p-1.5 rounded hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-600 dark:text-zinc-300"
                        >
                          <Scissors className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          title="Compress PDF"
                          onClick={() => openTool('compress', [file.path])}
                          className="p-1.5 rounded hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-600 dark:text-zinc-300"
                        >
                          <FileDown className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          title="Rename PDF"
                          onClick={() => {
                            setRenamingTarget({
                              path: file.path,
                              currentName: file.fileName,
                            });
                            setRenameValue(
                              file.fileName.replace(/\.pdf$/i, '')
                            );
                          }}
                          className="p-1.5 rounded hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-600 dark:text-zinc-300"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          title="Move to Folder..."
                          onClick={() => handleMoveFiles([file.path])}
                          className="p-1.5 rounded hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-600 dark:text-zinc-300"
                        >
                          <FolderInput className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          title="Show in Windows File Explorer"
                          onClick={() => revealInExplorer(file.path)}
                          className="p-1.5 rounded hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-600 dark:text-zinc-300"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                        </button>
                        {activeView === 'recents' ? (
                          <button
                            type="button"
                            title="Remove from Recents"
                            onClick={() => handleRemoveFromRecents([file.path])}
                            className="p-1.5 rounded hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-500 hover:text-slate-800 dark:hover:text-zinc-100"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        ) : activeView === 'folder' ? (
                          <button
                            type="button"
                            title="Move to Windows Recycle Bin"
                            onClick={() => handleRecycleDelete([file.path])}
                            className="p-1.5 rounded hover:bg-rose-500/15 text-slate-500 hover:text-rose-600"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Right-Side Quick Preview Pane */}
      {showPreviewPane && previewFile && (
        <QuickPreviewPane
          file={previewFile}
          onClose={() => setPreviewPath(null)}
        />
      )}
    </div>
  );
}
