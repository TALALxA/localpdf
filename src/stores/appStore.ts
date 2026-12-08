import { create } from 'zustand';
import {
  addLinkedFolder,
  consumeStartupOpenPdf,
  getAppSettings,
  getEngineHealth,
  getPdfDocumentInfo,
  pickFolder,
  removeLinkedFolder,
  setThemePreference,
} from '../lib/ipc';
import type {
  EngineHealth,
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

interface AppState {
  initialized: boolean;
  theme: ThemePreference;
  sidebarCollapsed: boolean;
  activeView: NavView;
  previousNonSearchView: NavView;
  selectedFolder: string | null;
  activeTool: ToolId | null;
  linkedFolders: string[];
  searchQuery: string;
  libraryRefreshTick: number;
  engineHealth: EngineHealth | null;

  // Viewer state (session password stays strictly in memory and resets on document change)
  viewerDoc: PdfDocumentInfo | null;
  viewerLoading: boolean;
  viewerPasswordMemory: string | undefined;
  viewerInitialPage: number;
  viewerInitialSearch: string;

  queuedToolPaths: string[];
  isDraggingFiles: boolean;

  initialize: () => Promise<void>;
  setTheme: (theme: ThemePreference) => Promise<void>;
  toggleSidebar: () => void;
  navigate: (view: NavView, folder?: string | null) => void;
  openTool: (tool: ToolId, paths?: string[]) => void;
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
  selectedFolder: null,
  activeTool: null,
  linkedFolders: [],
  searchQuery: '',
  libraryRefreshTick: 0,
  engineHealth: null,

  viewerDoc: null,
  viewerLoading: false,
  viewerPasswordMemory: undefined,
  viewerInitialPage: 0,
  viewerInitialSearch: '',

  queuedToolPaths: [],
  isDraggingFiles: false,

  initialize: async () => {
    if (get().initialized) return;
    const [settings, health, startupPdf] = await Promise.all([
      getAppSettings(),
      getEngineHealth(),
      consumeStartupOpenPdf(),
    ]);

    applyThemeToDom(settings.theme);

    set({
      initialized: true,
      theme: settings.theme,
      linkedFolders: settings.linkedFolders,
      engineHealth: health,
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

  navigate: (view, folder = null) =>
    set((state) => ({
      activeView: view,
      previousNonSearchView:
        view !== 'search' ? view : state.previousNonSearchView,
      selectedFolder: folder ?? (view === 'folder' ? state.selectedFolder : null),
      activeTool: view === 'tool' ? state.activeTool : null,
      ...(view !== 'search' ? { searchQuery: '' } : {}),
      ...(view !== 'viewer' ? { viewerPasswordMemory: undefined } : {}),
    })),

  openTool: (tool, paths) =>
    set((state) => ({
      activeView: 'tool',
      previousNonSearchView: 'tool',
      activeTool: tool,
      viewerPasswordMemory: undefined,
      queuedToolPaths:
        paths && paths.length > 0
          ? paths
          : state.viewerDoc
            ? [state.viewerDoc.path]
            : [],
    })),

  setSearchQuery: (q) =>
    set((state) => {
      const trimmed = q.trim();
      if (trimmed.length > 0) {
        const prev =
          state.activeView === 'search'
            ? state.previousNonSearchView
            : state.activeView;
        return {
          searchQuery: q,
          activeView: 'search',
          previousNonSearchView: prev,
        };
      }
      return {
        searchQuery: q,
        activeView:
          state.activeView === 'search'
            ? state.previousNonSearchView
            : state.activeView,
      };
    }),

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
      state.selectedFolder.toLowerCase().startsWith(path.toLowerCase())
        ? { activeView: 'hub', previousNonSearchView: 'hub', selectedFolder: null }
        : {}),
    }));
  },

  openPdfInViewer: async (path, opts) => {
    const targetPage = Math.max(0, opts?.initialPage ?? 0);
    const targetSearch = opts?.initialSearch ?? '';
    set({
      viewerLoading: true,
      activeView: 'viewer',
      viewerPasswordMemory: opts?.password,
      viewerInitialPage: targetPage,
      viewerInitialSearch: targetSearch,
    });

    const doc = await getPdfDocumentInfo(path, opts?.password, true);
    set((state) => ({
      viewerDoc: doc,
      viewerLoading: false,
      viewerPasswordMemory: doc.needsPassword ? undefined : opts?.password,
      libraryRefreshTick: state.libraryRefreshTick + 1,
    }));
  },

  handleDroppedPdfs: async (paths) => {
    if (paths.length === 0) return;
    const { activeView, activeTool } = get();
    if (activeView === 'tool' && activeTool) {
      set((state) => ({
        queuedToolPaths: Array.from(
          new Set([...state.queuedToolPaths, ...paths])
        ),
      }));
      return;
    }
    if (paths.length > 1) {
      set({
        activeView: 'tool',
        activeTool: 'merge',
        queuedToolPaths: paths,
      });
      return;
    }
    await get().openPdfInViewer(paths[0]);
  },

  setDraggingFiles: (isDraggingFiles) => set({ isDraggingFiles }),
}));
