import { create } from 'zustand';
import {
  addLinkedFolder,
  consumeStartupOpenPdf,
  getAppSettings,
  getPdfDocumentInfo,
  pickFolder,
  removeLinkedFolder,
  setThemePreference,
} from '../lib/ipc';
import type {
  NavView,
  PdfDocumentInfo,
  ThemePreference,
  ToolId,
} from '../lib/types';

export function applyThemeToDom(theme: ThemePreference): void {
  if (typeof document === 'undefined') return;
  const prefersDark =
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  const isDark = theme === 'dark' || (theme === 'system' && prefersDark);
  document.documentElement.classList.toggle('dark', isDark);
}

function isSameOrChildPath(candidate: string, root: string): boolean {
  const normCand = candidate.replace(/[\\/]+$/, '').toLowerCase();
  const normRoot = root.replace(/[\\/]+$/, '').toLowerCase();
  if (!normRoot) return false;
  if (normCand === normRoot) return true;
  return (
    normCand.startsWith(`${normRoot}\\`) || normCand.startsWith(`${normRoot}/`)
  );
}

let viewerOpenSeq = 0;

export interface UnsavedWorkState {
  source: 'edit' | 'organize' | 'viewer';
  summary: string;
}

export interface PendingUnsavedAction {
  confirmLabel: string;
  run: () => void;
}

interface AppState {
  initialized: boolean;
  theme: ThemePreference;
  sidebarCollapsed: boolean;
  activeView: NavView;
  previousNonSearchView: NavView;
  preViewerView: NavView;
  selectedFolder: string | null;
  activeTool: ToolId | null;
  linkedFolders: string[];
  searchQuery: string;
  libraryRefreshTick: number;

  // Unsaved-changes guard shared across Edit PDF, Organize Pages, and Viewer forms
  unsavedWork: UnsavedWorkState | null;
  pendingUnsavedAction: PendingUnsavedAction | null;

  // Viewer state (session password stays strictly in memory and resets on document change)
  viewerDoc: PdfDocumentInfo | null;
  viewerLoading: boolean;
  viewerPasswordMemory: string | undefined;
  viewerInitialPage: number;
  viewerInitialSearch: string;

  queuedToolPaths: string[];
  queuedToolPassword: string | undefined;
  isDraggingFiles: boolean;

  initialize: () => Promise<void>;
  setTheme: (theme: ThemePreference) => Promise<void>;
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setUnsavedWork: (work: UnsavedWorkState | null) => void;
  requestGuardedAction: (action: () => void, confirmLabel?: string) => void;
  confirmPendingUnsavedAction: () => void;
  cancelPendingUnsavedAction: () => void;
  navigate: (view: NavView, folder?: string | null) => void;
  openTool: (tool: ToolId, paths?: string[], password?: string) => void;
  setSearchQuery: (q: string) => void;
  bumpLibraryRefresh: () => void;
  promptLinkFolder: () => Promise<void>;
  unlinkFolder: (path: string) => Promise<void>;
  openPdfInViewer: (
    path: string,
    opts?: { password?: string; initialPage?: number; initialSearch?: string }
  ) => Promise<void>;
  handleDroppedPdfs: (paths: string[]) => Promise<void>;
  setDraggingFiles: (dragging: boolean) => void;
}

export const useAppStore = create<AppState>((set, get) => ({
  initialized: false,
  theme: 'system',
  sidebarCollapsed: false,
  activeView: 'hub',
  previousNonSearchView: 'hub',
  preViewerView: 'hub',
  selectedFolder: null,
  activeTool: null,
  linkedFolders: [],
  searchQuery: '',
  libraryRefreshTick: 0,

  unsavedWork: null,
  pendingUnsavedAction: null,

  viewerDoc: null,
  viewerLoading: false,
  viewerPasswordMemory: undefined,
  viewerInitialPage: 0,
  viewerInitialSearch: '',

  queuedToolPaths: [],
  queuedToolPassword: undefined,
  isDraggingFiles: false,

  initialize: async () => {
    if (get().initialized) return;
    const [settings, startupPdf] = await Promise.all([
      getAppSettings(),
      consumeStartupOpenPdf(),
    ]);

    applyThemeToDom(settings.theme);

    set({
      initialized: true,
      theme: settings.theme,
      linkedFolders: settings.linkedFolders,
    });

    if (startupPdf) {
      await get().openPdfInViewer(startupPdf);
    }
  },

  setTheme: async (theme) => {
    applyThemeToDom(theme);
    set({ theme });
    await setThemePreference(theme);
  },

  toggleSidebar: () =>
    set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),

  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),

  setUnsavedWork: (unsavedWork) => set({ unsavedWork }),

  requestGuardedAction: (action, confirmLabel = 'Discard & Leave') => {
    if (get().unsavedWork) {
      set({ pendingUnsavedAction: { confirmLabel, run: action } });
    } else {
      action();
    }
  },

  confirmPendingUnsavedAction: () => {
    const pending = get().pendingUnsavedAction;
    set({ unsavedWork: null, pendingUnsavedAction: null });
    pending?.run();
  },

  cancelPendingUnsavedAction: () => set({ pendingUnsavedAction: null }),

  navigate: (view, folder = null) => {
    const state = get();
    const isSameView =
      state.activeView === view &&
      (view !== 'folder' || folder === null || state.selectedFolder === folder);
    const execute = () =>
      set((cur) => ({
        unsavedWork: null,
        activeView: view,
        previousNonSearchView:
          view !== 'search' ? view : cur.previousNonSearchView,
        selectedFolder: folder ?? (view === 'folder' ? cur.selectedFolder : null),
        activeTool: view === 'tool' ? cur.activeTool : null,
        ...(view !== 'search' ? { searchQuery: '' } : {}),
        ...(view !== 'viewer' ? { viewerPasswordMemory: undefined } : {}),
        ...(view !== 'tool' ? { queuedToolPassword: undefined } : {}),
      }));

    if (!isSameView && state.unsavedWork) {
      set({
        pendingUnsavedAction: {
          confirmLabel: 'Discard & Leave',
          run: execute,
        },
      });
      return;
    }
    execute();
  },

  openTool: (tool, paths, password) => {
    const execute = () =>
      set(() => ({
        unsavedWork: null,
        activeView: 'tool',
        previousNonSearchView: 'tool',
        activeTool: tool,
        viewerPasswordMemory: undefined,
        queuedToolPaths: paths && paths.length > 0 ? paths : [],
        queuedToolPassword: paths && paths.length > 0 ? password : undefined,
      }));

    if (get().unsavedWork) {
      set({
        pendingUnsavedAction: {
          confirmLabel: 'Discard & Switch',
          run: execute,
        },
      });
      return;
    }
    execute();
  },

  setSearchQuery: (q) => {
    const state = get();
    const trimmed = q.trim();
    if (trimmed.length > 0 && state.unsavedWork && state.activeView !== 'search') {
      set({
        pendingUnsavedAction: {
          confirmLabel: 'Discard & Search',
          run: () => get().setSearchQuery(q),
        },
      });
      return;
    }
    set((cur) => {
      if (trimmed.length > 0) {
        const prev =
          cur.activeView === 'search'
            ? cur.previousNonSearchView
            : cur.activeView;
        return {
          searchQuery: q,
          activeView: 'search',
          previousNonSearchView: prev,
        };
      }
      return {
        searchQuery: q,
        activeView:
          cur.activeView === 'search'
            ? cur.previousNonSearchView
            : cur.activeView,
      };
    });
  },

  bumpLibraryRefresh: () =>
    set((state) => ({ libraryRefreshTick: state.libraryRefreshTick + 1 })),

  promptLinkFolder: async () => {
    const picked = await pickFolder('Link Local PDF Folder');
    if (!picked) return;
    const updated = await addLinkedFolder(picked);
    set({
      linkedFolders: updated.linkedFolders,
      activeView: 'folder',
      previousNonSearchView: 'folder',
      selectedFolder: picked,
      searchQuery: '',
    });
  },

  unlinkFolder: async (path) => {
    const updated = await removeLinkedFolder(path);
    set((state) => ({
      linkedFolders: updated.linkedFolders,
      ...(state.selectedFolder &&
      isSameOrChildPath(state.selectedFolder, path)
        ? { activeView: 'hub', previousNonSearchView: 'hub', selectedFolder: null }
        : {}),
    }));
  },

  openPdfInViewer: async (path, opts) => {
    const state = get();
    const isSameViewerUnlock =
      state.activeView === 'viewer' &&
      state.viewerDoc?.path.toLowerCase() === path.toLowerCase() &&
      state.viewerDoc?.needsPassword;

    if (state.unsavedWork && !isSameViewerUnlock) {
      set({
        pendingUnsavedAction: {
          confirmLabel: 'Discard & Open PDF',
          run: () => {
            void get().openPdfInViewer(path, opts);
          },
        },
      });
      return;
    }

    const seq = ++viewerOpenSeq;
    const targetPage = Math.max(0, opts?.initialPage ?? 0);
    const targetSearch = opts?.initialSearch ?? '';
    set((cur) => {
      const nextPreViewer =
        cur.activeView !== 'viewer' && cur.activeView !== 'search'
          ? cur.activeView
          : cur.activeView === 'search' &&
              cur.previousNonSearchView !== 'viewer'
            ? cur.previousNonSearchView
            : cur.preViewerView;
      return {
        unsavedWork: null,
        viewerLoading: true,
        activeView: 'viewer',
        preViewerView: nextPreViewer,
        viewerPasswordMemory: opts?.password,
        viewerInitialPage: targetPage,
        viewerInitialSearch: targetSearch,
        queuedToolPassword: undefined,
      };
    });

    try {
      const doc = await getPdfDocumentInfo(path, opts?.password, true);
      if (seq !== viewerOpenSeq) return;
      set((state) => ({
        viewerDoc: doc,
        viewerLoading: false,
        viewerPasswordMemory: doc.needsPassword ? undefined : opts?.password,
        libraryRefreshTick: state.libraryRefreshTick + 1,
      }));
    } catch (err) {
      if (seq !== viewerOpenSeq) return;
      set({
        viewerDoc: {
          path,
          fileName: path.split(/[\\/]/).pop() ?? path,
          fileSizeBytes: 0,
          isEncrypted: false,
          needsPassword: false,
          title: null,
          author: null,
          pages: [],
          bookmarks: [],
          errorMessage: `Failed to open PDF: ${String(err)}`,
        },
        viewerLoading: false,
        viewerPasswordMemory: undefined,
      });
    }
  },

  handleDroppedPdfs: async (paths) => {
    if (paths.length === 0) return;
    const { activeView, activeTool, unsavedWork } = get();
    if (activeView === 'tool' && activeTool) {
      if (
        activeTool === 'split' ||
        activeTool === 'organize' ||
        activeTool === 'edit'
      ) {
        const replaceTarget = () =>
          set({
            unsavedWork: null,
            queuedToolPaths: [paths[0]],
            queuedToolPassword: undefined,
          });
        if (unsavedWork) {
          set({
            pendingUnsavedAction: {
              confirmLabel: 'Discard & Switch PDF',
              run: replaceTarget,
            },
          });
        } else {
          replaceTarget();
        }
      } else {
        set((state) => ({
          queuedToolPaths: Array.from(
            new Set([...state.queuedToolPaths, ...paths])
          ),
          queuedToolPassword: undefined,
        }));
      }
      return;
    }
    if (paths.length > 1) {
      get().openTool('merge', paths);
      return;
    }
    await get().openPdfInViewer(paths[0]);
  },

  setDraggingFiles: (isDraggingFiles) => set({ isDraggingFiles }),
}));
