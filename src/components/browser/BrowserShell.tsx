import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronRight,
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
import { formatFileSize } from '../../lib/format';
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
import { LazyPdfThumbnail } from '../common/LazyPdfThumbnail';
import { ConfirmModal } from '../common/Modal';
import { ToastBanner, useToast } from '../common/ToastBanner';
import { QuickPreviewPane } from './QuickPreviewPane';

type SortField = 'name' | 'modified' | 'size' | 'pages';
type SortDir = 'asc' | 'desc';
type SearchScopeFilter = 'all' | 'filename' | 'text';

function buildBreadcrumbs(
  folderPath: string,
  linkedFolders: string[]
): { label: string; path: string }[] {
  const clean = folderPath.replace(/[\\/]+$/, '');
  if (!clean) return [];

  // Prefer anchoring breadcrumbs at the matching linked root folder so users don't step above it unintentionally
  const lower = clean.toLowerCase();
  const matchingRoot = linkedFolders
    .map((f) => f.replace(/[\\/]+$/, ''))
    .filter(
      (root) =>
        lower === root.toLowerCase() ||
        lower.startsWith(`${root.toLowerCase()}\\`) ||
        lower.startsWith(`${root.toLowerCase()}/`)
    )
    .sort((a, b) => b.length - a.length)[0];

  if (matchingRoot) {
    const rootName =
      matchingRoot.split(/[\\/]/).filter(Boolean).pop() || matchingRoot;
    const crumbs = [{ label: rootName, path: matchingRoot }];
    const remainder = clean
      .slice(matchingRoot.length)
      .replace(/^[\\/]+/, '');
    if (remainder) {
      let acc = matchingRoot;
      for (const seg of remainder.split(/[\\/]/).filter(Boolean)) {
        acc = `${acc}\\${seg}`;
        crumbs.push({ label: seg, path: acc });
      }
    }
    return crumbs;
  }

  const parts = clean.split(/[\\/]/).filter(Boolean);
  const crumbs: { label: string; path: string }[] = [];
  let acc = '';
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (i === 0 && /^[a-zA-Z]:$/.test(seg)) {
      acc = `${seg}\\`;
      crumbs.push({ label: seg, path: acc });
    } else {
      acc = acc ? (acc.endsWith('\\') ? `${acc}${seg}` : `${acc}\\${seg}`) : seg;
      crumbs.push({ label: seg, path: acc });
    }
  }
  return crumbs;
}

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
  if (file.isEncrypted) {
    return <Lock className="w-7 h-7 text-amber-500" />;
  }
  if (!file.isValid) {
    return <AlertTriangle className="w-7 h-7 text-rose-500" />;
  }
  return (
    <LazyPdfThumbnail
      docPath={file.path}
      pageIndex={0}
      targetWidthPx={220}
      reloadKey={file.mtimeSecs}
      alt={file.fileName}
      className="w-full h-full flex items-center justify-center"
      imgClassName="w-full h-full object-contain bg-white"
      placeholder={<FileText className="w-8 h-8 text-rose-500/70" />}
    />
  );
}

export function BrowserShell() {
  const activeView = useAppStore((s) => s.activeView);
  const selectedFolder = useAppStore((s) => s.selectedFolder);
  const linkedFolders = useAppStore((s) => s.linkedFolders);
  const searchQuery = useAppStore((s) => s.searchQuery);
  const libraryRefreshTick = useAppStore((s) => s.libraryRefreshTick);
  const navigate = useAppStore((s) => s.navigate);
  const openPdfInViewer = useAppStore((s) => s.openPdfInViewer);
  const openTool = useAppStore((s) => s.openTool);
  const bumpLibraryRefresh = useAppStore((s) => s.bumpLibraryRefresh);

  const [subfolders, setSubfolders] = useState<SubfolderEntry[]>([]);
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [files, setFiles] = useState<IndexedPdfRecord[]>([]);
  const [searchHits, setSearchHits] = useState<LibrarySearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');
  const [sortField, setSortField] = useState<SortField>('name');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [searchScope, setSearchScope] = useState<SearchScopeFilter>('all');
  const [searchFolderFilter, setSearchFolderFilter] = useState<string>('all');

  const [showPreviewPane, setShowPreviewPane] = useState(true);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const lastSelectIdxRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);

  // Inline dialogs & confirmation modals
  const [creatingSubfolder, setCreatingSubfolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renamingTarget, setRenamingTarget] = useState<{
    path: string;
    currentName: string;
  } | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [pendingRecycleTargets, setPendingRecycleTargets] = useState<
    string[] | null
  >(null);
  const [confirmClearRecentsOpen, setConfirmClearRecentsOpen] = useState(false);

  const { message: toastMsg, show: showToast, dismiss: dismissToast } =
    useToast(3600);

  // Set sensible default sort when switching views
  useEffect(() => {
    if (activeView === 'recents') {
      setSortField('modified');
      setSortDir('desc');
    } else {
      setSortField('name');
      setSortDir('asc');
    }
    setSearchScope('all');
    setSearchFolderFilter('all');
  }, [activeView]);

  const loadContents = useCallback(async () => {
    const seq = ++loadSeqRef.current;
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
        if (seq !== loadSeqRef.current) return;
        setSearchHits(hits);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setActionError(String(err));
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
      return;
    }

    setLoading(true);
    try {
      if (activeView === 'folder' && selectedFolder) {
        const res = await browseFolder(selectedFolder);
        if (seq !== loadSeqRef.current) return;
        setSubfolders(res.subfolders);
        setParentPath(res.parentPath);
        setFiles(res.files);
      } else if (activeView === 'recents') {
        const list = await listRecentPdfs();
        if (seq !== loadSeqRef.current) return;
        setSubfolders([]);
        setParentPath(null);
        setFiles(list);
      } else if (activeView === 'favorites') {
        const list = await listFavoritePdfs();
        if (seq !== loadSeqRef.current) return;
        setSubfolders([]);
        setParentPath(null);
        setFiles(list);
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setActionError(String(err));
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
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
    lastSelectIdxRef.current = null;
    setCreatingSubfolder(false);
    setRenamingTarget(null);
  }, [activeView, selectedFolder]);

  const sortedFiles = useMemo(() => {
    const mult = sortDir === 'asc' ? 1 : -1;
    return [...files].sort((a, b) => {
      if (sortField === 'name') {
        return (
          a.fileName.localeCompare(b.fileName, undefined, {
            numeric: true,
            sensitivity: 'base',
          }) * mult
        );
      }
      if (sortField === 'modified') {
        const aTime =
          activeView === 'recents'
            ? (a.lastOpenedAt ?? a.mtimeSecs)
            : a.mtimeSecs;
        const bTime =
          activeView === 'recents'
            ? (b.lastOpenedAt ?? b.mtimeSecs)
            : b.mtimeSecs;
        return (aTime - bTime) * mult;
      }
      if (sortField === 'size') {
        return (a.fileSize - b.fileSize) * mult;
      }
      return ((a.pageCount ?? -1) - (b.pageCount ?? -1)) * mult;
    });
  }, [files, sortField, sortDir, activeView]);

  const searchFolders = useMemo(() => {
    const set = new Set<string>();
    for (const h of searchHits) {
      if (h.file.parentDir) set.add(h.file.parentDir);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [searchHits]);

  const filteredSearchHits = useMemo(() => {
    return searchHits.filter((h) => {
      if (searchScope === 'filename' && h.matchedPage !== null) return false;
      if (searchScope === 'text' && h.matchedPage === null) return false;
      if (
        searchFolderFilter !== 'all' &&
        h.file.parentDir !== searchFolderFilter
      ) {
        return false;
      }
      return true;
    });
  }, [searchHits, searchScope, searchFolderFilter]);

  const displayedFiles = useMemo(() => {
    if (activeView === 'search') {
      return filteredSearchHits.map((h) => h.file);
    }
    return sortedFiles;
  }, [activeView, sortedFiles, filteredSearchHits]);

  const previewFile = useMemo(
    () => displayedFiles.find((f) => f.path === previewPath) ?? null,
    [displayedFiles, previewPath]
  );

  const toggleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDir(field === 'name' ? 'asc' : 'desc');
    }
  };

  const toggleSelect = (path: string, index: number, shiftKey = false) => {
    if (shiftKey && lastSelectIdxRef.current !== null) {
      const start = Math.min(lastSelectIdxRef.current, index);
      const end = Math.max(lastSelectIdxRef.current, index);
      setSelectedPaths((prev) => {
        const next = new Set(prev);
        for (let i = start; i <= end; i++) {
          const item = sortedFiles[i];
          if (item) next.add(item.path);
        }
        return next;
      });
      lastSelectIdxRef.current = index;
      return;
    }

    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
    lastSelectIdxRef.current = index;
  };

  const allSelected =
    sortedFiles.length > 0 && selectedPaths.size === sortedFiles.length;

  const toggleSelectAll = () => {
    if (allSelected) {
      setSelectedPaths(new Set());
    } else {
      setSelectedPaths(new Set(sortedFiles.map((f) => f.path)));
    }
  };

  const handleToggleStar = async (
    e: React.MouseEvent,
    file: IndexedPdfRecord
  ) => {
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
      showToast(
        pathsToMove.length === 1
          ? 'Moved 1 PDF.'
          : `Moved ${pathsToMove.length} PDFs.`
      );
      bumpLibraryRefresh();
    } catch (err) {
      setActionError(String(err));
    }
  };

  const executeRecycleDelete = async (pathsToDelete: string[]) => {
    if (pathsToDelete.length === 0) return;
    try {
      await deleteToRecycleBin(pathsToDelete);
      if (previewPath && pathsToDelete.includes(previewPath)) {
        setPreviewPath(null);
      }
      setSelectedPaths(new Set());
      showToast(
        pathsToDelete.length === 1
          ? 'Moved 1 item to Recycle Bin.'
          : `Moved ${pathsToDelete.length} items to Recycle Bin.`
      );
      bumpLibraryRefresh();
    } catch (err) {
      setActionError(String(err));
    }
  };

  const handleRemoveFromRecents = useCallback(
    async (pathsToRemove: string[]) => {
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
    },
    [previewPath, bumpLibraryRefresh]
  );

  const executeClearRecents = async () => {
    try {
      await clearRecents();
      setPreviewPath(null);
      setSelectedPaths(new Set());
      showToast('Cleared recent files history.');
      bumpLibraryRefresh();
    } catch (err) {
      setActionError(String(err));
    }
  };

  // Keyboard navigation across file list (Arrows, Enter, F2, Delete, Escape, Ctrl+A)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        pendingRecycleTargets ||
        confirmClearRecentsOpen ||
        document.querySelector('[role="dialog"][aria-modal="true"]')
      ) {
        return;
      }

      const target = e.target as HTMLElement | null;
      const inEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (e.key === 'Escape') {
        if (creatingSubfolder) {
          e.preventDefault();
          setCreatingSubfolder(false);
          return;
        }
        if (renamingTarget) {
          e.preventDefault();
          setRenamingTarget(null);
          return;
        }
        if (!inEditable && selectedPaths.size > 0) {
          e.preventDefault();
          setSelectedPaths(new Set());
          return;
        }
      }

      if (inEditable) return;

      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        (e.code === 'KeyA' || e.key.toLowerCase() === 'a') &&
        activeView !== 'search' &&
        sortedFiles.length > 0
      ) {
        e.preventDefault();
        setSelectedPaths(new Set(sortedFiles.map((f) => f.path)));
        return;
      }

      if (displayedFiles.length === 0) return;

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const curIdx = displayedFiles.findIndex((f) => f.path === previewPath);
        const nextIdx =
          e.key === 'ArrowDown'
            ? curIdx < 0
              ? 0
              : Math.min(displayedFiles.length - 1, curIdx + 1)
            : curIdx < 0
              ? displayedFiles.length - 1
              : Math.max(0, curIdx - 1);
        setPreviewPath(displayedFiles[nextIdx].path);
        return;
      }

      if (e.key === 'Enter' && previewFile) {
        // Avoid hijacking Enter when a specific button has focus
        if (target && target.tagName === 'BUTTON') return;
        e.preventDefault();
        if (activeView === 'search') {
          const hit = filteredSearchHits.find(
            (h) => h.file.path === previewFile.path
          );
          void openPdfInViewer(previewFile.path, {
            initialPage: hit?.matchedPage ? hit.matchedPage - 1 : 0,
            initialSearch: searchQuery.trim(),
          });
        } else {
          void openPdfInViewer(previewFile.path);
        }
        return;
      }

      if (e.key === 'F2' && previewFile && activeView === 'folder') {
        e.preventDefault();
        setRenamingTarget({
          path: previewFile.path,
          currentName: previewFile.fileName,
        });
        setRenameValue(previewFile.fileName.replace(/\.pdf$/i, ''));
        return;
      }

      if (e.key === 'Delete') {
        const targets =
          selectedPaths.size > 0
            ? Array.from(selectedPaths)
            : previewFile
              ? [previewFile.path]
              : [];
        if (targets.length === 0) return;
        if (activeView === 'folder') {
          e.preventDefault();
          setPendingRecycleTargets(targets);
        } else if (activeView === 'recents') {
          e.preventDefault();
          void handleRemoveFromRecents(targets);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    pendingRecycleTargets,
    confirmClearRecentsOpen,
    creatingSubfolder,
    renamingTarget,
    selectedPaths,
    activeView,
    filteredSearchHits,
    searchQuery,
    sortedFiles,
    displayedFiles,
    previewPath,
    previewFile,
    openPdfInViewer,
    handleRemoveFromRecents,
  ]);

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

  const breadcrumbs = useMemo(
    () =>
      activeView === 'folder' && selectedFolder
        ? buildBreadcrumbs(selectedFolder, linkedFolders)
        : [],
    [activeView, selectedFolder, linkedFolders]
  );

  const selectedArray = Array.from(selectedPaths);

  return (
    <div className="h-full flex overflow-hidden relative">
      {/* Main Browser Column */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* Folder / View Header Bar */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-zinc-800 bg-white/60 dark:bg-zinc-950/60 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            {activeView === 'folder' && parentPath && (
              <button
                type="button"
                onClick={() => navigate('folder', parentPath)}
                aria-label={`Up to ${parentPath}`}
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
              {breadcrumbs.length > 0 ? (
                <nav
                  aria-label="Folder breadcrumbs"
                  className="flex items-center flex-wrap gap-0.5 text-sm font-bold text-slate-900 dark:text-zinc-100"
                >
                  {breadcrumbs.map((crumb, idx) => {
                    const isLast = idx === breadcrumbs.length - 1;
                    return (
                      <span
                        key={crumb.path}
                        className="inline-flex items-center gap-0.5 min-w-0"
                      >
                        {idx > 0 && (
                          <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        )}
                        {isLast ? (
                          <span className="truncate" title={crumb.path}>
                            {crumb.label}
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => navigate('folder', crumb.path)}
                            title={crumb.path}
                            className="truncate text-slate-500 dark:text-zinc-400 hover:text-rose-600 dark:hover:text-rose-400 transition-colors"
                          >
                            {crumb.label}
                          </button>
                        )}
                      </span>
                    );
                  })}
                </nav>
              ) : (
                <h1
                  className="text-sm font-bold text-slate-900 dark:text-zinc-100 truncate"
                  title={heading}
                >
                  {heading}
                </h1>
              )}
              <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                {activeView === 'search'
                  ? `${filteredSearchHits.length} match${filteredSearchHits.length === 1 ? '' : 'es'} across linked folders`
                  : `${subfolders.length > 0 ? `${subfolders.length} folder${subfolders.length === 1 ? '' : 's'} • ` : ''}${files.length} PDF${files.length === 1 ? '' : 's'}`}
              </p>
            </div>
          </div>

          {/* Right Toolbar Controls */}
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {activeView === 'recents' && files.length > 0 && (
              <button
                type="button"
                onClick={() => setConfirmClearRecentsOpen(true)}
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

            {activeView !== 'search' && files.length > 1 && (
              <div className="inline-flex items-center gap-1">
                <select
                  aria-label="Sort PDFs by"
                  value={sortField}
                  onChange={(e) => setSortField(e.target.value as SortField)}
                  className="px-2 py-1.5 rounded-lg text-xs bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-slate-700 dark:text-zinc-200 focus:outline-none focus:border-rose-500"
                >
                  <option value="name">Name</option>
                  <option value="modified">Date</option>
                  <option value="size">Size</option>
                  <option value="pages">Pages</option>
                </select>
                <button
                  type="button"
                  onClick={() =>
                    setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
                  }
                  aria-label={
                    sortDir === 'asc' ? 'Sort descending' : 'Sort ascending'
                  }
                  title={sortDir === 'asc' ? 'Ascending' : 'Descending'}
                  className="p-1.5 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-300 hover:border-slate-300"
                >
                  {sortDir === 'asc' ? (
                    <ArrowUp className="w-3.5 h-3.5" />
                  ) : (
                    <ArrowDown className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            )}

            {activeView !== 'search' && (
              <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800">
                <button
                  type="button"
                  onClick={() => setViewMode('list')}
                  aria-label="List view"
                  aria-pressed={viewMode === 'list'}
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
                  aria-label="Thumbnail grid view"
                  aria-pressed={viewMode === 'grid'}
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
              aria-pressed={showPreviewPane}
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

        {/* Search Filter Bar */}
        {activeView === 'search' && searchHits.length > 0 && (
          <div className="px-5 py-2 border-b border-slate-200/80 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-900/40 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="inline-flex items-center gap-1">
              {(
                [
                  ['all', 'All Matches'],
                  ['filename', 'Filename Only'],
                  ['text', 'Page Text'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setSearchScope(id)}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                    searchScope === id
                      ? 'bg-rose-600 text-white'
                      : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-200/70 dark:hover:bg-zinc-800'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {searchFolders.length > 1 && (
              <select
                aria-label="Filter search results by folder"
                value={searchFolderFilter}
                onChange={(e) => setSearchFolderFilter(e.target.value)}
                className="max-w-xs px-2 py-1 rounded-md text-xs bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-slate-700 dark:text-zinc-200"
              >
                <option value="all">All folders ({searchFolders.length})</option>
                {searchFolders.map((dir) => (
                  <option key={dir} value={dir}>
                    {dir.split(/[\\/]/).pop() || dir}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}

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
              aria-label="Subfolder name"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setCreatingSubfolder(false);
                }
              }}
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
              aria-label="New file or folder name"
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setRenamingTarget(null);
                }
              }}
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
          <div className="mx-5 mt-3 px-3.5 py-2 rounded-lg bg-slate-900 dark:bg-zinc-800 text-white flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium">
              {selectedArray.length} PDF{selectedArray.length === 1 ? '' : 's'}{' '}
              selected
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {!allSelected && (
                <button
                  type="button"
                  onClick={toggleSelectAll}
                  className="px-2 py-1 rounded bg-white/10 hover:bg-white/20"
                >
                  Select All
                </button>
              )}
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
                  onClick={() => setPendingRecycleTargets(selectedArray)}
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
            filteredSearchHits.length === 0 ? (
              <div className="p-12 text-center text-xs text-slate-500 dark:text-zinc-400">
                {loading
                  ? 'Searching...'
                  : 'No matching files or text found in your folders.'}
              </div>
            ) : (
              <div className="space-y-2">
                {filteredSearchHits.map((hit, i) => (
                  <div
                    key={`${hit.file.id}-${hit.matchedPage ?? 0}-${i}`}
                    tabIndex={0}
                    onClick={() => setPreviewPath(hit.file.path)}
                    onDoubleClick={() =>
                      openPdfInViewer(hit.file.path, {
                        initialPage: hit.matchedPage ? hit.matchedPage - 1 : 0,
                        initialSearch: searchQuery.trim(),
                      })
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && e.target === e.currentTarget) {
                        void openPdfInViewer(hit.file.path, {
                          initialPage: hit.matchedPage
                            ? hit.matchedPage - 1
                            : 0,
                          initialSearch: searchQuery.trim(),
                        });
                      }
                    }}
                    className={`p-3.5 rounded-xl border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/50 ${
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
                      <div
                        className="flex items-center gap-1 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            void openPdfInViewer(hit.file.path, {
                              initialPage: hit.matchedPage
                                ? hit.matchedPage - 1
                                : 0,
                              initialSearch: searchQuery.trim(),
                            })
                          }
                          className="px-2.5 py-1 rounded-md text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-rose-600 hover:text-white text-slate-700 dark:text-zinc-200 transition-colors"
                        >
                          Open{hit.matchedPage ? ` p.${hit.matchedPage}` : ''}
                        </button>
                        <button
                          type="button"
                          aria-label={`Edit ${hit.file.fileName}`}
                          title="Edit PDF"
                          onClick={() => openTool('edit', [hit.file.path])}
                          className="p-1.5 rounded-md text-violet-600 dark:text-violet-400 hover:bg-violet-500/15 transition-colors"
                        >
                          <FilePenLine className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Show ${hit.file.fileName} in Explorer`}
                          title="Show in Windows File Explorer"
                          onClick={() => void revealInExplorer(hit.file.path)}
                          className="p-1.5 rounded-md text-slate-500 dark:text-zinc-400 hover:bg-slate-200 dark:hover:bg-zinc-700 transition-colors"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                        </button>
                      </div>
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
          ) : subfolders.length === 0 && sortedFiles.length === 0 ? (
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
            </div>
          ) : viewMode === 'grid' ? (
            /* Thumbnail Grid Mode */
            <div className="space-y-5">
              {subfolders.length > 0 && (
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
                  {subfolders.map((sub) => (
                    <div
                      key={sub.path}
                      tabIndex={0}
                      onClick={() => navigate('folder', sub.path)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && e.target === e.currentTarget) {
                          navigate('folder', sub.path);
                        }
                      }}
                      className="group p-3 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 hover:border-amber-500/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/50 flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <FolderOpen className="w-5 h-5 text-amber-500 shrink-0" />
                        <span className="text-xs font-medium truncate">
                          {sub.name}
                        </span>
                      </div>
                      <button
                        type="button"
                        aria-label={`Rename folder ${sub.name}`}
                        title="Rename folder"
                        onClick={(e) => {
                          e.stopPropagation();
                          setRenamingTarget({
                            path: sub.path,
                            currentName: sub.name,
                          });
                          setRenameValue(sub.name);
                        }}
                        className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-400"
                      >
                        <Pencil className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
                {sortedFiles.map((file, idx) => {
                  const isSelected = selectedPaths.has(file.path);
                  const isPreview = previewPath === file.path;
                  return (
                    <div
                      key={file.path}
                      tabIndex={0}
                      onClick={() => setPreviewPath(file.path)}
                      onDoubleClick={() => openPdfInViewer(file.path)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && e.target === e.currentTarget) {
                          void openPdfInViewer(file.path);
                        }
                      }}
                      className={`group rounded-xl p-3 border transition-all cursor-pointer flex flex-col focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/50 ${
                        isPreview
                          ? 'bg-rose-50/70 dark:bg-rose-950/20 border-rose-500/60 shadow-xs'
                          : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700'
                      }`}
                    >
                      <div className="flex items-center justify-between mb-2">
                        <input
                          type="checkbox"
                          aria-label={`Select ${file.fileName}`}
                          checked={isSelected}
                          onChange={() => {}}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleSelect(file.path, idx, e.shiftKey);
                          }}
                          className="rounded accent-rose-600"
                        />
                        <div className="flex items-center gap-0.5">
                          <button
                            type="button"
                            aria-label={
                              file.isFavorite
                                ? `Remove ${file.fileName} from Favorites`
                                : `Add ${file.fileName} to Favorites`
                            }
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
                              aria-label={`Remove ${file.fileName} from Recents`}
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
            /* Clean List Mode with Sortable Column Header */
            <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden divide-y divide-slate-200/80 dark:divide-zinc-800">
              {sortedFiles.length > 0 && (
                <div className="px-4 py-2 bg-slate-50/90 dark:bg-zinc-900/90 flex items-center justify-between gap-3 text-[11px] font-semibold text-slate-500 dark:text-zinc-400 select-none">
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <input
                      type="checkbox"
                      aria-label="Select all PDFs"
                      checked={allSelected}
                      onChange={toggleSelectAll}
                      className="rounded accent-rose-600 shrink-0"
                    />
                    <button
                      type="button"
                      onClick={() => toggleSort('name')}
                      className="inline-flex items-center gap-1 hover:text-slate-800 dark:hover:text-zinc-200"
                    >
                      <span>Name</span>
                      {sortField === 'name' &&
                        (sortDir === 'asc' ? (
                          <ArrowUp className="w-3 h-3" />
                        ) : (
                          <ArrowDown className="w-3 h-3" />
                        ))}
                    </button>
                  </div>
                  <div className="hidden sm:flex items-center gap-4 shrink-0">
                    <button
                      type="button"
                      onClick={() => toggleSort('pages')}
                      className="inline-flex items-center gap-0.5 hover:text-slate-800 dark:hover:text-zinc-200"
                    >
                      <span>Pages</span>
                      {sortField === 'pages' &&
                        (sortDir === 'asc' ? (
                          <ArrowUp className="w-3 h-3" />
                        ) : (
                          <ArrowDown className="w-3 h-3" />
                        ))}
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleSort('size')}
                      className="inline-flex items-center gap-0.5 hover:text-slate-800 dark:hover:text-zinc-200"
                    >
                      <span>Size</span>
                      {sortField === 'size' &&
                        (sortDir === 'asc' ? (
                          <ArrowUp className="w-3 h-3" />
                        ) : (
                          <ArrowDown className="w-3 h-3" />
                        ))}
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleSort('modified')}
                      className="inline-flex items-center gap-0.5 hover:text-slate-800 dark:hover:text-zinc-200"
                    >
                      <span>Date</span>
                      {sortField === 'modified' &&
                        (sortDir === 'asc' ? (
                          <ArrowUp className="w-3 h-3" />
                        ) : (
                          <ArrowDown className="w-3 h-3" />
                        ))}
                    </button>
                  </div>
                </div>
              )}

              {/* Subfolder rows */}
              {subfolders.map((sub) => (
                <div
                  key={sub.path}
                  tabIndex={0}
                  onClick={() => navigate('folder', sub.path)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && e.target === e.currentTarget) {
                      navigate('folder', sub.path);
                    }
                  }}
                  className="group px-4 py-2.5 flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-zinc-800/50 focus-visible:outline-none focus-visible:bg-slate-50 dark:focus-visible:bg-zinc-800/60 cursor-pointer"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <FolderOpen className="w-4 h-4 text-amber-500 shrink-0" />
                    <span className="text-xs font-semibold text-slate-800 dark:text-zinc-200 truncate">
                      {sub.name}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
                    <button
                      type="button"
                      aria-label={`Rename subfolder ${sub.name}`}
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
                      aria-label={`Show ${sub.name} in Explorer`}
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
                      aria-label={`Move ${sub.name} to Recycle Bin`}
                      title="Move subfolder to Recycle Bin"
                      onClick={(e) => {
                        e.stopPropagation();
                        setPendingRecycleTargets([sub.path]);
                      }}
                      className="p-1.5 rounded hover:bg-rose-500/15 text-slate-500 hover:text-rose-600"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}

              {/* PDF file rows */}
              {sortedFiles.map((file, idx) => {
                const isSelected = selectedPaths.has(file.path);
                const isPreview = previewPath === file.path;
                return (
                  <div
                    key={file.path}
                    tabIndex={0}
                    onClick={() => setPreviewPath(file.path)}
                    onDoubleClick={() => openPdfInViewer(file.path)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && e.target === e.currentTarget) {
                        void openPdfInViewer(file.path);
                      }
                    }}
                    className={`group px-4 py-2.5 flex items-center justify-between gap-3 cursor-pointer transition-colors focus-visible:outline-none ${
                      isPreview
                        ? 'bg-rose-50/70 dark:bg-rose-950/25'
                        : 'hover:bg-slate-50 dark:hover:bg-zinc-800/50 focus-visible:bg-slate-50 dark:focus-visible:bg-zinc-800/50'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <input
                        type="checkbox"
                        aria-label={`Select ${file.fileName}`}
                        checked={isSelected}
                        onChange={() => {}}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleSelect(file.path, idx, e.shiftKey);
                        }}
                        className="rounded accent-rose-600 shrink-0"
                      />
                      <button
                        type="button"
                        aria-label={
                          file.isFavorite
                            ? `Remove ${file.fileName} from Favorites`
                            : `Add ${file.fileName} to Favorites`
                        }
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

                    {/* Metadata + Hover/Focus Quick Actions */}
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-[11px] text-slate-500 dark:text-zinc-400 tabular-nums hidden sm:inline">
                        {file.pageCount !== null ? `${file.pageCount}p • ` : ''}
                        {formatFileSize(file.fileSize)}
                      </span>

                      <div
                        className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          aria-label={`Open ${file.fileName} in Viewer`}
                          title="Open in Viewer"
                          onClick={() => openPdfInViewer(file.path)}
                          className="p-1.5 rounded text-rose-600 dark:text-rose-400 hover:bg-rose-500/15 transition-colors"
                        >
                          <Eye className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Edit ${file.fileName}`}
                          title="Edit PDF"
                          onClick={() => openTool('edit', [file.path])}
                          className="p-1.5 rounded text-violet-600 dark:text-violet-400 hover:bg-violet-500/15 transition-colors"
                        >
                          <FilePenLine className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Organize ${file.fileName}`}
                          title="Organize Pages"
                          onClick={() => openTool('organize', [file.path])}
                          className="p-1.5 rounded text-sky-600 dark:text-sky-400 hover:bg-sky-500/15 transition-colors"
                        >
                          <LayoutPanelTop className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Split ${file.fileName}`}
                          title="Split PDF"
                          onClick={() => openTool('split', [file.path])}
                          className="p-1.5 rounded text-orange-600 dark:text-orange-400 hover:bg-orange-500/15 transition-colors"
                        >
                          <Scissors className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Compress ${file.fileName}`}
                          title="Compress PDF"
                          onClick={() => openTool('compress', [file.path])}
                          className="p-1.5 rounded text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/15 transition-colors"
                        >
                          <FileDown className="w-3.5 h-3.5" />
                        </button>
                        <div className="mx-1 h-3.5 w-px bg-slate-200 dark:bg-zinc-700" />
                        <button
                          type="button"
                          aria-label={`Rename ${file.fileName}`}
                          title="Rename PDF (F2)"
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
                          aria-label={`Move ${file.fileName} to folder`}
                          title="Move to Folder..."
                          onClick={() => handleMoveFiles([file.path])}
                          className="p-1.5 rounded hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-600 dark:text-zinc-300"
                        >
                          <FolderInput className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Show ${file.fileName} in Windows File Explorer`}
                          title="Show in Windows File Explorer"
                          onClick={() => revealInExplorer(file.path)}
                          className="p-1.5 rounded hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-600 dark:text-zinc-300"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                        </button>
                        {activeView === 'recents' ? (
                          <button
                            type="button"
                            aria-label={`Remove ${file.fileName} from Recents`}
                            title="Remove from Recents"
                            onClick={() => handleRemoveFromRecents([file.path])}
                            className="p-1.5 rounded hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-500 hover:text-slate-800 dark:hover:text-zinc-100"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        ) : activeView === 'folder' ? (
                          <button
                            type="button"
                            aria-label={`Move ${file.fileName} to Recycle Bin`}
                            title="Move to Windows Recycle Bin"
                            onClick={() =>
                              setPendingRecycleTargets([file.path])
                            }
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

      {/* Right-Side Quick Preview Pane (docked >= lg, slide-over overlay on narrow windows) */}
      {showPreviewPane && previewFile && (
        <>
          <div
            onClick={() => setPreviewPath(null)}
            className="lg:hidden fixed inset-0 z-30 bg-black/30 backdrop-blur-[1px]"
          />
          <div className="fixed lg:static right-0 top-14 bottom-0 z-40 lg:z-auto shadow-2xl lg:shadow-none">
            <QuickPreviewPane
              file={previewFile}
              onClose={() => setPreviewPath(null)}
            />
          </div>
        </>
      )}

      {/* Recycle Bin Confirmation Modal */}
      {pendingRecycleTargets && pendingRecycleTargets.length > 0 && (
        <ConfirmModal
          title="Move to Recycle Bin?"
          message={
            pendingRecycleTargets.length === 1 ? (
              <>
                Move{' '}
                <span className="font-semibold">
                  {pendingRecycleTargets[0].split(/[\\/]/).pop()}
                </span>{' '}
                to the Windows Recycle Bin? You can restore it from the Recycle
                Bin later.
              </>
            ) : (
              <>
                Move{' '}
                <span className="font-semibold">
                  {pendingRecycleTargets.length} selected items
                </span>{' '}
                to the Windows Recycle Bin? You can restore them from the
                Recycle Bin later.
              </>
            )
          }
          confirmLabel="Move to Recycle Bin"
          onConfirm={() => {
            const targets = pendingRecycleTargets;
            setPendingRecycleTargets(null);
            void executeRecycleDelete(targets);
          }}
          onCancel={() => setPendingRecycleTargets(null)}
        />
      )}

      {/* Clear Recents Confirmation Modal */}
      {confirmClearRecentsOpen && (
        <ConfirmModal
          title="Clear Recent Files History?"
          message="This only clears your Recents list inside LocalPDF. All PDF files remain safely untouched on your PC."
          confirmLabel="Clear Recents"
          onConfirm={() => {
            setConfirmClearRecentsOpen(false);
            void executeClearRecents();
          }}
          onCancel={() => setConfirmClearRecentsOpen(false)}
        />
      )}

      <ToastBanner message={toastMsg} onDismiss={dismissToast} />
    </div>
  );
}
