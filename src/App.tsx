import { lazy, Suspense, useEffect, useRef } from 'react';
import { FileUp } from 'lucide-react';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { ConfirmModal } from './components/common/Modal';
import { ToastBanner, useToast } from './components/common/ToastBanner';
import { ToolHub } from './components/hub/ToolHub';
import { Sidebar } from './components/layout/Sidebar';
import { TopBar } from './components/layout/TopBar';
import { ToolShell } from './components/tools/ToolShell';
import {
  subscribeCliOpenPdf,
  subscribeLibraryUpdated,
  subscribeNativeFileDrop,
  subscribeWindowCloseRequested,
} from './lib/ipc';
import { applyThemeToDom, useAppStore } from './stores/appStore';

const BrowserShell = lazy(() =>
  import('./components/browser/BrowserShell').then((m) => ({
    default: m.BrowserShell,
  }))
);
const ViewerShell = lazy(() =>
  import('./components/viewer/ViewerShell').then((m) => ({
    default: m.ViewerShell,
  }))
);

function ViewFallback() {
  return (
    <div className="h-full flex items-center justify-center text-xs text-slate-400">
      Loading...
    </div>
  );
}

export function App() {
  const initialize = useAppStore((s) => s.initialize);
  const activeView = useAppStore((s) => s.activeView);
  const activeTool = useAppStore((s) => s.activeTool);
  const isDraggingFiles = useAppStore((s) => s.isDraggingFiles);
  const setDraggingFiles = useAppStore((s) => s.setDraggingFiles);
  const openPdfInViewer = useAppStore((s) => s.openPdfInViewer);
  const handleDroppedPdfs = useAppStore((s) => s.handleDroppedPdfs);
  const handleDroppedImages = useAppStore((s) => s.handleDroppedImages);
  const bumpLibraryRefresh = useAppStore((s) => s.bumpLibraryRefresh);
  const unsavedWork = useAppStore((s) => s.unsavedWork);
  const pendingUnsavedAction = useAppStore((s) => s.pendingUnsavedAction);
  const confirmPendingUnsavedAction = useAppStore(
    (s) => s.confirmPendingUnsavedAction
  );
  const cancelPendingUnsavedAction = useAppStore(
    (s) => s.cancelPendingUnsavedAction
  );

  const {
    message: globalToast,
    show: showGlobalToast,
    dismiss: dismissGlobalToast,
  } = useToast(3600);

  useEffect(() => {
    void initialize();
  }, [initialize]);

  // Keep 'system' theme synced with Windows OS Dark/Light preference changes
  useEffect(() => {
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      if (useAppStore.getState().theme === 'system') {
        applyThemeToDom('system');
      }
    };
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  // Auto-collapse sidebar when crossing below 920px so narrow windows keep workspace room
  const wasNarrowRef = useRef<boolean>(
    typeof window !== 'undefined' ? window.innerWidth < 920 : false
  );
  useEffect(() => {
    if (wasNarrowRef.current) {
      useAppStore.getState().setSidebarCollapsed(true);
    }
    const onResize = () => {
      const isNarrow = window.innerWidth < 920;
      if (isNarrow !== wasNarrowRef.current) {
        wasNarrowRef.current = isNarrow;
        if (isNarrow) {
          useAppStore.getState().setSidebarCollapsed(true);
        }
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Global navigation shortcuts: Ctrl+B (Sidebar), Ctrl+1..4 (Views), Alt+Left (Back)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const target = e.target as HTMLElement | null;
      const inEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        if ((e.code === 'KeyB' || key === 'b') && !inEditable) {
          e.preventDefault();
          useAppStore.getState().toggleSidebar();
          return;
        }
        if (!inEditable && (key === '1' || key === '2' || key === '3' || key === '4')) {
          const st = useAppStore.getState();
          if (key === '1') {
            e.preventDefault();
            st.navigate('hub');
          } else if (key === '2') {
            e.preventDefault();
            st.navigate('recents');
          } else if (key === '3') {
            e.preventDefault();
            st.navigate('favorites');
          } else if (key === '4' && st.linkedFolders.length > 0) {
            e.preventDefault();
            st.navigate('folder', st.linkedFolders[0]);
          }
          return;
        }
      }

      if (e.altKey && e.key === 'ArrowLeft' && !inEditable) {
        const st = useAppStore.getState();
        if (st.activeView === 'viewer') {
          e.preventDefault();
          st.navigate(
            st.preViewerView && st.preViewerView !== 'viewer'
              ? st.preViewerView
              : 'hub'
          );
        } else if (st.activeView === 'tool') {
          e.preventDefault();
          st.navigate('hub');
        } else if (st.activeView === 'search') {
          e.preventDefault();
          st.setSearchQuery('');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Listen for Windows File Explorer "Open With" CLI events, watcher updates, drag-and-drop, and close guard
  useEffect(() => {
    let disposed = false;
    let unlistenCli: (() => void) | undefined;
    let unlistenLibrary: (() => void) | undefined;
    let unlistenDrop: (() => void) | undefined;
    let unlistenClose: (() => void) | undefined;

    void subscribeCliOpenPdf((pdfPath) => {
      void openPdfInViewer(pdfPath);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenCli = fn;
    });

    void subscribeLibraryUpdated(() => {
      bumpLibraryRefresh();
    }).then((fn) => {
      if (disposed) fn();
      else unlistenLibrary = fn;
    });

    void subscribeNativeFileDrop({
      onHoverChange: setDraggingFiles,
      onDropPdfPaths: (paths) => {
        void handleDroppedPdfs(paths);
      },
      onDropImagePaths: (paths) => {
        handleDroppedImages(paths);
      },
      onDropNonPdf: (rejected) => {
        showGlobalToast(
          rejected === 1
            ? 'Skipped 1 unsupported file. Drop PDF or JPG/PNG/WebP images.'
            : `Skipped ${rejected} unsupported files. Drop PDF or JPG/PNG/WebP images.`
        );
      },
    }).then((fn) => {
      if (disposed) fn();
      else unlistenDrop = fn;
    });

    void subscribeWindowCloseRequested(
      () => useAppStore.getState().hasAnyUnsavedWorkForClose().dirty,
      (proceedClose) => {
        useAppStore
          .getState()
          .requestGuardedAction(proceedClose, 'Discard & Close');
      }
    ).then((fn) => {
      if (disposed) fn();
      else unlistenClose = fn;
    });

    return () => {
      disposed = true;
      unlistenCli?.();
      unlistenLibrary?.();
      unlistenDrop?.();
      unlistenClose?.();
    };
  }, [
    openPdfInViewer,
    handleDroppedPdfs,
    handleDroppedImages,
    setDraggingFiles,
    bumpLibraryRefresh,
    showGlobalToast,
  ]);

  return (
    <ErrorBoundary>
      <div className="h-screen w-screen flex overflow-hidden bg-slate-50 text-slate-900 dark:bg-zinc-950 dark:text-zinc-100 relative">
        <Sidebar />

        <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
          <TopBar />

          <main
            className={`flex-1 ${
              activeView === 'viewer' ||
              (activeView === 'tool' && activeTool === 'edit')
                ? 'overflow-hidden'
                : 'overflow-y-auto'
            }`}
          >
            {activeView === 'hub' && <ToolHub />}
            <Suspense fallback={<ViewFallback />}>
              {activeView === 'viewer' && <ViewerShell />}
              {activeView === 'tool' && <ToolShell />}
              {(activeView === 'recents' ||
                activeView === 'favorites' ||
                activeView === 'folder' ||
                activeView === 'search') && <BrowserShell />}
            </Suspense>
          </main>
        </div>

        {/* File Drop Overlay */}
        {isDraggingFiles && (
          <div className="pointer-events-none absolute inset-3 z-50 rounded-2xl border-2 border-dashed border-rose-500 bg-rose-500/10 backdrop-blur-[2px] flex flex-col items-center justify-center">
            <div className="px-6 py-4 rounded-xl bg-white dark:bg-zinc-900 shadow-lg border border-rose-500/30 flex items-center gap-3">
              <FileUp className="w-5 h-5 text-rose-600 dark:text-rose-400" />
              <span className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                Drop PDF or image files here
              </span>
            </div>
          </div>
        )}

        {/* Unsaved Changes Confirmation Dialog */}
        {pendingUnsavedAction && unsavedWork && (
          <ConfirmModal
            title="Discard Unsaved Changes?"
            message={unsavedWork.summary}
            confirmLabel={pendingUnsavedAction.confirmLabel}
            cancelLabel="Stay"
            tone="danger"
            onConfirm={confirmPendingUnsavedAction}
            onCancel={cancelPendingUnsavedAction}
          />
        )}

        <ToastBanner message={globalToast} onDismiss={dismissGlobalToast} />
      </div>
    </ErrorBoundary>
  );
}
