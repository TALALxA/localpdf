import { lazy, Suspense, useEffect } from 'react';
import { FileUp } from 'lucide-react';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { ToolHub } from './components/hub/ToolHub';
import { Sidebar } from './components/layout/Sidebar';
import { TopBar } from './components/layout/TopBar';
import { ToolShell } from './components/tools/ToolShell';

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
import {
  subscribeCliOpenPdf,
  subscribeLibraryUpdated,
  subscribeNativeFileDrop,
} from './lib/ipc';
import { applyThemeToDom, useAppStore } from './stores/appStore';

export function App() {
  const initialize = useAppStore((s) => s.initialize);
  const activeView = useAppStore((s) => s.activeView);
  const activeTool = useAppStore((s) => s.activeTool);
  const isDraggingFiles = useAppStore((s) => s.isDraggingFiles);
  const setDraggingFiles = useAppStore((s) => s.setDraggingFiles);
  const openPdfInViewer = useAppStore((s) => s.openPdfInViewer);
  const handleDroppedPdfs = useAppStore((s) => s.handleDroppedPdfs);
  const bumpLibraryRefresh = useAppStore((s) => s.bumpLibraryRefresh);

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

  // Listen for Windows File Explorer "Open With" CLI events, live folder watcher updates & drag-and-drop
  useEffect(() => {
    let disposed = false;
    let unlistenCli: (() => void) | undefined;
    let unlistenLibrary: (() => void) | undefined;
    let unlistenDrop: (() => void) | undefined;

    void subscribeCliOpenPdf((pdfPath) => {
      void openPdfInViewer(pdfPath);
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlistenCli = fn;
      }
    });

    void subscribeLibraryUpdated(() => {
      bumpLibraryRefresh();
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlistenLibrary = fn;
      }
    });

    void subscribeNativeFileDrop({
      onHoverChange: setDraggingFiles,
      onDropPdfPaths: (paths) => {
        void handleDroppedPdfs(paths);
      },
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlistenDrop = fn;
      }
    });

    return () => {
      disposed = true;
      unlistenCli?.();
      unlistenLibrary?.();
      unlistenDrop?.();
    };
  }, [openPdfInViewer, handleDroppedPdfs, setDraggingFiles, bumpLibraryRefresh]);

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
              Drop PDF files here
            </span>
          </div>
        </div>
      )}
      </div>
    </ErrorBoundary>
  );
}
