import { create } from 'zustand';
import {
  addLinkedFolder,
  consumeStartupOpenPdf,
  getAppSettings,
  getEngineHealth,
  inspectPdfSummary,
  pickFolderToLink,
  removeLinkedFolder,
  setThemePreference,
} from '../lib/ipc';
import type {
  EngineHealth,
  NavView,
  PdfQuickSummary,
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
  selectedFolder: string | null;
  activeTool: ToolId | null;
  linkedFolders: string[];
  searchQuery: string;
  engineHealth: EngineHealth | null;
  activePdf: PdfQuickSummary | null;
  queuedToolPaths: string[];
  isDraggingFiles: boolean;

  initialize: () => Promise<void>;
  setTheme: (theme: ThemePreference) => Promise<void>;
  toggleSidebar: () => void;
  navigate: (view: NavView, folder?: string | null) => void;
  openTool: (tool: ToolId, paths?: string[]) => void;
  setSearchQuery: (q: string) => void;
  promptLinkFolder: () => Promise<void>;
  unlinkFolder: (path: string) => Promise<void>;
  openPdfInViewer: (path: string, password?: string) => Promise<void>;
  handleDroppedPdfs: (paths: string[]) => Promise<void>;
  setDraggingFiles: (dragging: boolean) => void;
}

export const useAppStore = create<AppState>((set, get) => ({
  initialized: false,
  theme: 'system',
  sidebarCollapsed: false,
  activeView: 'hub',
  selectedFolder: null,
  activeTool: null,
  linkedFolders: [],
  searchQuery: '',
  engineHealth: null,
  activePdf: null,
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
    set({
      activeView: view,
      selectedFolder: folder,
      activeTool: view === 'tool' ? get().activeTool : null,
    }),

  openTool: (tool, paths) =>
    set((state) => ({
      activeView: 'tool',
      activeTool: tool,
      queuedToolPaths:
        paths && paths.length > 0
          ? paths
          : state.activePdf
            ? [state.activePdf.path]
            : [],
    })),

  setSearchQuery: (searchQuery) => set({ searchQuery }),

  promptLinkFolder: async () => {
    const picked = await pickFolderToLink();
    if (!picked) return;
    const updated = await addLinkedFolder(picked);
    set({
      linkedFolders: updated.linkedFolders,
      activeView: 'folder',
      selectedFolder: picked,
    });
  },

  unlinkFolder: async (path) => {
    const updated = await removeLinkedFolder(path);
    set((state) => ({
      linkedFolders: updated.linkedFolders,
      ...(state.selectedFolder === path
        ? { activeView: 'hub', selectedFolder: null }
        : {}),
    }));
  },

  openPdfInViewer: async (path, password) => {
    const summary = await inspectPdfSummary(path, password);
    set({
      activePdf: summary,
      activeView: 'viewer',
    });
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
