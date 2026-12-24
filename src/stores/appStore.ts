import { create } from 'zustand';
import {
  addLinkedFolder,
  consumeStartupOpenPdf,
  getAppSettings,
  getPdfDocumentInfo,
  pickFolder,
  pickPdfFiles,
  removeLinkedFolder,
  setThemePreference,
} from '../lib/ipc';
import type {
  NavView,
  PdfDocumentInfo,
  ThemePreference,
  ToolId,
  ViewerTabFormDraft,
  ViewerTabSession,
  ViewerTabViewState,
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

function defaultViewerTabViewState(
  initialPage = 0,
  initialSearch = ''
): ViewerTabViewState {
  return {
    currentPage: Math.max(0, initialPage),
    scrollTop: 0,
    zoomScale: 1.15,
    fitMode: 'width',
    twoPageSpread: false,
    viewRotation: 0,
    darkReadingMode: false,
    drawerOpen: false,
    drawerTab: 'thumbs',
    findOpen: initialSearch.trim().length > 0,
    findQuery: initialSearch.trim(),
    findMatchCase: false,
    findWholeWord: false,
  };
}

let tabIdCounter = 1;
let jumpNonceCounter = 1;
const tabOpenSeq = new Map<string, number>();

interface UnsavedWorkState {
  source: 'edit' | 'organize' | 'viewer';
  summary: string;
}

interface PendingUnsavedAction {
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

  // Unsaved-changes guard for Edit PDF, Organize Pages, and Viewer tab/window close
  unsavedWork: UnsavedWorkState | null;
  pendingUnsavedAction: PendingUnsavedAction | null;

  // Multi-PDF Viewer tab state (passwords stay strictly in memory & wipe on tab close)
  viewerTabs: ViewerTabSession[];
  activeViewerTabId: string | null;

  queuedToolPaths: string[];
  queuedToolPassword: string | undefined;
  queuedToolSeq: number;
  isDraggingFiles: boolean;

  initialize: () => Promise<void>;
  setTheme: (theme: ThemePreference) => Promise<void>;
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setUnsavedWork: (work: UnsavedWorkState | null) => void;
  hasAnyUnsavedWorkForClose: () => { dirty: boolean; summary: string };
  requestGuardedAction: (action: () => void, confirmLabel?: string) => void;
  confirmPendingUnsavedAction: () => void;
  cancelPendingUnsavedAction: () => void;
  navigate: (view: NavView, folder?: string | null) => void;
  openTool: (tool: ToolId, paths?: string[], password?: string) => void;
  clearQueuedToolPaths: () => void;
  setSearchQuery: (q: string) => void;
  bumpLibraryRefresh: () => void;
  promptLinkFolder: () => Promise<void>;
  unlinkFolder: (path: string) => Promise<void>;
  openPdfInViewer: (
    path: string,
    opts?: {
      password?: string;
      initialPage?: number;
      initialSearch?: string;
      forceReload?: boolean;
    }
  ) => Promise<void>;
  consumeViewerTabJump: (tabId: string) => void;
  switchViewerTab: (tabId: string) => void;
  closeViewerTab: (tabId: string) => void;
  updateViewerTabViewState: (
    tabId: string,
    patch: Partial<ViewerTabViewState>
  ) => void;
  updateViewerTabFormDraft: (
    tabId: string,
    draft: ViewerTabFormDraft | null
  ) => void;
  openNewViewerTabViaDialog: () => Promise<void>;
  handleDroppedPdfs: (paths: string[]) => Promise<void>;
  handleDroppedImages: (paths: string[]) => void;
  setDraggingFiles: (dragging: boolean) => void;
}

function syncActiveTabPointers(
  tabs: ViewerTabSession[],
  activeId: string | null
) {
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0] ?? null;
  return {
    viewerTabs: tabs,
    activeViewerTabId: active ? active.id : null,
  };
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

  viewerTabs: [],
  activeViewerTabId: null,

  queuedToolPaths: [],
  queuedToolPassword: undefined,
  queuedToolSeq: 0,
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

  hasAnyUnsavedWorkForClose: () => {
    const state = get();
    if (state.unsavedWork) {
      return { dirty: true, summary: state.unsavedWork.summary };
    }
    const dirtyTabs = state.viewerTabs.filter((t) => t.formDraft?.dirty);
    if (dirtyTabs.length > 0) {
      const names = dirtyTabs
        .map((t) => `"${t.doc?.fileName ?? t.path.split(/[\\/]/).pop()}"`)
        .join(', ');
      return {
        dirty: true,
        summary: `You have unsaved form edits in ${dirtyTabs.length === 1 ? names : `${dirtyTabs.length} open tabs (${names})`}.`,
      };
    }
    return { dirty: false, summary: '' };
  },

  requestGuardedAction: (action, confirmLabel = 'Discard & Leave') => {
    const check = get().hasAnyUnsavedWorkForClose();
    if (check.dirty) {
      set({
        unsavedWork: get().unsavedWork ?? {
          source: 'viewer',
          summary: check.summary,
        },
        pendingUnsavedAction: { confirmLabel, run: action },
      });
    } else {
      action();
    }
  },

  confirmPendingUnsavedAction: () => {
    const pending = get().pendingUnsavedAction;
    set({ unsavedWork: null, pendingUnsavedAction: null });
    pending?.run();
  },

  cancelPendingUnsavedAction: () =>
    set((cur) => ({
      pendingUnsavedAction: null,
      // Clear transient viewer-close prompt state so Stay never leaves a phantom unsaved lock
      unsavedWork:
        cur.unsavedWork?.source === 'viewer' ? null : cur.unsavedWork,
    })),

  navigate: (view, folder = null) => {
    const state = get();
    const isSameView =
      state.activeView === view &&
      (view !== 'folder' || folder === null || state.selectedFolder === folder);

    // Tabs stay open in memory when navigating away from Viewer, so only active tool edits need guarding
    const shouldGuard =
      !isSameView &&
      state.unsavedWork !== null &&
      state.unsavedWork.source !== 'viewer';

    const execute = () =>
      set((cur) => ({
        unsavedWork: null,
        activeView: view,
        previousNonSearchView:
          view !== 'search' ? view : cur.previousNonSearchView,
        selectedFolder: folder ?? (view === 'folder' ? cur.selectedFolder : null),
        activeTool: view === 'tool' ? cur.activeTool : null,
        ...(view !== 'search' ? { searchQuery: '' } : {}),
        ...(view !== 'tool' ? { queuedToolPassword: undefined } : {}),
      }));

    if (shouldGuard) {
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
    const state = get();
    const shouldGuard =
      state.unsavedWork !== null && state.unsavedWork.source !== 'viewer';

    const execute = () =>
      set((cur) => ({
        unsavedWork: null,
        activeView: 'tool',
        previousNonSearchView: 'tool',
        activeTool: tool,
        queuedToolPaths: paths && paths.length > 0 ? paths : [],
        queuedToolPassword: paths && paths.length > 0 ? password : undefined,
        queuedToolSeq: cur.queuedToolSeq + 1,
      }));

    if (shouldGuard) {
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

  clearQueuedToolPaths: () =>
    set({ queuedToolPaths: [], queuedToolPassword: undefined }),

  setSearchQuery: (q) => {
    const state = get();
    const trimmed = q.trim();
    const shouldGuard =
      trimmed.length > 0 &&
      state.unsavedWork !== null &&
      state.unsavedWork.source !== 'viewer' &&
      state.activeView !== 'search';

    if (shouldGuard) {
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
      ...(state.selectedFolder && isSameOrChildPath(state.selectedFolder, path)
        ? {
            activeView: 'hub',
            previousNonSearchView: 'hub',
            selectedFolder: null,
          }
        : {}),
    }));
  },

  openPdfInViewer: async (path, opts) => {
    const state = get();
    if (state.unsavedWork && state.unsavedWork.source !== 'viewer') {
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

    const normLower = path.toLowerCase();
    const existingTab = state.viewerTabs.find(
      (t) => t.path.toLowerCase() === normLower
    );

    const targetPage = Math.max(0, opts?.initialPage ?? 0);
    const targetSearch = opts?.initialSearch ?? '';
    const hasExplicitJump =
      opts?.initialPage !== undefined ||
      (opts?.initialSearch !== undefined && opts.initialSearch.trim().length > 0);

    // Already open & unlocked (and not re-submitting a password or forcing reload): focus existing tab immediately
    if (
      existingTab &&
      existingTab.doc &&
      !existingTab.doc.needsPassword &&
      !existingTab.doc.errorMessage &&
      opts?.password === undefined &&
      !opts?.forceReload
    ) {
      const nextJumpNonce = hasExplicitJump
        ? jumpNonceCounter++
        : existingTab.jumpNonce;
      set((cur) => {
        const nextPreViewer =
          cur.activeView !== 'viewer' && cur.activeView !== 'search'
            ? cur.activeView
            : cur.activeView === 'search' &&
                cur.previousNonSearchView !== 'viewer'
              ? cur.previousNonSearchView
              : cur.preViewerView;
        const nextTabs = cur.viewerTabs.map((t) =>
          t.id !== existingTab.id
            ? t
            : {
                ...t,
                initialPage: hasExplicitJump ? targetPage : t.initialPage,
                initialSearch: hasExplicitJump ? targetSearch : t.initialSearch,
                jumpNonce: nextJumpNonce,
                viewState: hasExplicitJump
                  ? {
                      ...t.viewState,
                      currentPage:
                        opts?.initialPage !== undefined
                          ? targetPage
                          : t.viewState.currentPage,
                      ...(targetSearch.trim()
                        ? { findOpen: true, findQuery: targetSearch.trim() }
                        : {}),
                    }
                  : t.viewState,
              }
        );
        return {
          unsavedWork: null,
          activeView: 'viewer',
          preViewerView: nextPreViewer,
          queuedToolPassword: undefined,
          ...syncActiveTabPointers(nextTabs, existingTab.id),
        };
      });
      return;
    }

    const tabId = existingTab ? existingTab.id : `tab-${tabIdCounter++}`;
    const seq = (tabOpenSeq.get(tabId) ?? 0) + 1;
    tabOpenSeq.set(tabId, seq);
    const initialJumpNonce = hasExplicitJump ? jumpNonceCounter++ : 0;

    set((cur) => {
      const nextPreViewer =
        cur.activeView !== 'viewer' && cur.activeView !== 'search'
          ? cur.activeView
          : cur.activeView === 'search' &&
              cur.previousNonSearchView !== 'viewer'
            ? cur.previousNonSearchView
            : cur.preViewerView;

      const updatedTab: ViewerTabSession = existingTab
        ? {
            ...existingTab,
            loading: true,
            passwordMemory: opts?.forceReload
              ? opts?.password
              : opts?.password ?? existingTab.passwordMemory,
            initialPage: targetPage,
            initialSearch: targetSearch,
            jumpNonce: initialJumpNonce,
            reloadNonce: existingTab.reloadNonce + (opts?.forceReload ? 1 : 0),
            formDraft: opts?.forceReload ? null : existingTab.formDraft,
          }
        : {
            id: tabId,
            path,
            doc: null,
            loading: true,
            passwordMemory: opts?.password,
            initialPage: targetPage,
            initialSearch: targetSearch,
            jumpNonce: initialJumpNonce,
            reloadNonce: 0,
            viewState: defaultViewerTabViewState(targetPage, targetSearch),
            formDraft: null,
          };

      const nextTabs = existingTab
        ? cur.viewerTabs.map((t) => (t.id === tabId ? updatedTab : t))
        : [...cur.viewerTabs, updatedTab];

      return {
        unsavedWork: null,
        activeView: 'viewer',
        preViewerView: nextPreViewer,
        queuedToolPassword: undefined,
        ...syncActiveTabPointers(nextTabs, tabId),
      };
    });

    try {
      const doc = await getPdfDocumentInfo(path, opts?.password, true);
      if (tabOpenSeq.get(tabId) !== seq) return;
      set((cur) => {
        if (!cur.viewerTabs.some((t) => t.id === tabId)) return cur;
        const nextTabs = cur.viewerTabs.map((t) =>
          t.id === tabId
            ? {
                ...t,
                doc,
                loading: false,
                passwordMemory: doc.needsPassword ? undefined : opts?.password,
              }
            : t
        );
        return {
          ...syncActiveTabPointers(nextTabs, cur.activeViewerTabId),
          libraryRefreshTick: cur.libraryRefreshTick + 1,
        };
      });
    } catch (err) {
      if (tabOpenSeq.get(tabId) !== seq) return;
      set((cur) => {
        if (!cur.viewerTabs.some((t) => t.id === tabId)) return cur;
        const errDoc: PdfDocumentInfo = {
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
        };
        const nextTabs = cur.viewerTabs.map((t) =>
          t.id === tabId
            ? {
                ...t,
                doc: errDoc,
                loading: false,
                passwordMemory: undefined,
              }
            : t
        );
        return syncActiveTabPointers(nextTabs, cur.activeViewerTabId);
      });
    }
  },

  consumeViewerTabJump: (tabId) => {
    set((cur) => ({
      viewerTabs: cur.viewerTabs.map((t) =>
        t.id === tabId
          ? { ...t, initialPage: 0, initialSearch: '', jumpNonce: 0 }
          : t
      ),
    }));
  },

  switchViewerTab: (tabId) => {
    set((cur) => {
      if (!cur.viewerTabs.some((t) => t.id === tabId)) return cur;
      return {
        activeView: 'viewer',
        ...syncActiveTabPointers(cur.viewerTabs, tabId),
      };
    });
  },

  closeViewerTab: (tabId) => {
    const state = get();
    const target = state.viewerTabs.find((t) => t.id === tabId);
    if (!target) return;

    const performClose = () => {
      set((cur) => {
        const idx = cur.viewerTabs.findIndex((t) => t.id === tabId);
        if (idx === -1) return cur;
        // Wipe in-memory password & sequence tracker for closed tab
        tabOpenSeq.delete(tabId);
        const nextTabs = cur.viewerTabs.filter((t) => t.id !== tabId);
        if (nextTabs.length === 0) {
          const fallbackView =
            cur.preViewerView && cur.preViewerView !== 'viewer'
              ? cur.preViewerView
              : 'hub';
          return {
            activeView:
              cur.activeView === 'viewer' ? fallbackView : cur.activeView,
            ...syncActiveTabPointers([], null),
          };
        }
        const nextActiveId =
          cur.activeViewerTabId === tabId
            ? nextTabs[Math.min(idx, nextTabs.length - 1)].id
            : cur.activeViewerTabId;
        return syncActiveTabPointers(nextTabs, nextActiveId);
      });
    };

    if (target.formDraft?.dirty) {
      const name =
        target.doc?.fileName ?? target.path.split(/[\\/]/).pop() ?? target.path;
      set({
        unsavedWork: {
          source: 'viewer',
          summary: `You have unsaved form field changes in "${name}".`,
        },
        pendingUnsavedAction: {
          confirmLabel: 'Discard & Close Tab',
          run: performClose,
        },
      });
      return;
    }

    performClose();
  },

  updateViewerTabViewState: (tabId, patch) => {
    set((cur) => ({
      viewerTabs: cur.viewerTabs.map((t) =>
        t.id === tabId ? { ...t, viewState: { ...t.viewState, ...patch } } : t
      ),
    }));
  },

  updateViewerTabFormDraft: (tabId, draft) => {
    set((cur) => ({
      viewerTabs: cur.viewerTabs.map((t) =>
        t.id === tabId ? { ...t, formDraft: draft } : t
      ),
    }));
  },

  openNewViewerTabViaDialog: async () => {
    const picked = await pickPdfFiles(true);
    for (const p of picked) {
      await get().openPdfInViewer(p);
    }
  },

  handleDroppedPdfs: async (paths) => {
    if (paths.length === 0) return;
    const { activeView, activeTool, unsavedWork } = get();
    if (activeView === 'tool' && activeTool) {
      if (
        activeTool === 'split' ||
        activeTool === 'organize' ||
        activeTool === 'edit' ||
        activeTool === 'images' ||
        activeTool === 'protect' ||
        activeTool === 'metadata'
      ) {
        const replaceTarget = () =>
          set((cur) => ({
            unsavedWork: null,
            queuedToolPaths: [paths[0]],
            queuedToolPassword: undefined,
            queuedToolSeq: cur.queuedToolSeq + 1,
          }));
        if (unsavedWork && unsavedWork.source !== 'viewer') {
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
          queuedToolSeq: state.queuedToolSeq + 1,
        }));
      }
      return;
    }
    if (paths.length > 1 && activeView !== 'viewer') {
      get().openTool('merge', paths);
      return;
    }
    for (const p of paths) {
      await get().openPdfInViewer(p);
    }
  },

  handleDroppedImages: (paths) => {
    if (paths.length === 0) return;
    const { activeView, activeTool } = get();
    if (activeView === 'tool' && activeTool === 'images') {
      set((state) => ({
        queuedToolPaths: Array.from(
          new Set([...state.queuedToolPaths, ...paths])
        ),
        queuedToolSeq: state.queuedToolSeq + 1,
      }));
    } else {
      get().openTool('images', paths);
    }
  },

  setDraggingFiles: (isDraggingFiles) => set({ isDraggingFiles }),
}));
