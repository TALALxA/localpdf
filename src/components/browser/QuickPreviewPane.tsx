import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Eye,
  FilePenLine,
  Lock,
  X,
} from 'lucide-react';
import { formatFileSize } from '../../lib/format';
import { renderPdfPageBlobUrl } from '../../lib/ipc';
import type { IndexedPdfRecord } from '../../lib/types';
import { useAppStore } from '../../stores/appStore';

interface QuickPreviewPaneProps {
  file: IndexedPdfRecord;
  onClose: () => void;
}

export function QuickPreviewPane({ file, onClose }: QuickPreviewPaneProps) {
  const openPdfInViewer = useAppStore((s) => s.openPdfInViewer);
  const openTool = useAppStore((s) => s.openTool);

  const [pageIdx, setPageIdx] = useState(0);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const blobUrlRef = useRef<string | null>(null);
  const lastFilePathRef = useRef(file.path);

  const effectivePageIdx = lastFilePathRef.current === file.path ? pageIdx : 0;

  useEffect(() => {
    lastFilePathRef.current = file.path;
    setPageIdx(0);
  }, [file.path]);

  useEffect(() => {
    // Clear previous file/page image immediately so stale previews never flash
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
    setBlobUrl(null);

    if (file.isEncrypted || !file.isValid || !file.pageCount) {
      setLoading(false);
      return;
    }

    const clampedPage = Math.min(
      Math.max(0, effectivePageIdx),
      Math.max(0, file.pageCount - 1)
    );
    let cancelled = false;
    setLoading(true);

    renderPdfPageBlobUrl(file.path, clampedPage, 360)
      .then((url) => {
        if (cancelled) {
          URL.revokeObjectURL(url);
          return;
        }
        blobUrlRef.current = url;
        setBlobUrl(url);
        setLoading(false);
      })
      .catch(() => {
        if (!cancelled) {
          setBlobUrl(null);
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    file.path,
    file.mtimeSecs,
    file.isEncrypted,
    file.isValid,
    file.pageCount,
    effectivePageIdx,
  ]);

  useEffect(() => {
    return () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, []);

  const totalPages = file.pageCount ?? 0;
  const modifiedLabel =
    file.mtimeSecs > 0
      ? new Date(file.mtimeSecs * 1000).toLocaleDateString(undefined, {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
        })
      : null;

  return (
    <aside
      aria-label="Quick Preview"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (totalPages <= 1 || file.isEncrypted || !file.isValid) return;
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          setPageIdx((p) => Math.max(0, p - 1));
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          setPageIdx((p) => Math.min(totalPages - 1, p + 1));
        }
      }}
      className="w-80 max-w-[85vw] h-full shrink-0 border-l border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 flex flex-col overflow-hidden focus:outline-none"
    >
      <div className="h-11 px-3.5 flex items-center justify-between border-b border-slate-200 dark:border-zinc-800">
        <span className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-zinc-400">
          Quick Preview
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close preview pane"
          className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200"
          title="Close preview pane"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Rendered page preview */}
      <div className="flex-1 overflow-y-auto p-4 flex flex-col items-center">
        <div className="w-full aspect-[1/1.38] rounded-lg bg-slate-100 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 flex items-center justify-center overflow-hidden relative shadow-2xs">
          {file.isEncrypted ? (
            <div className="p-5 text-center">
              <Lock className="w-7 h-7 text-amber-500 mx-auto mb-2" />
              <p className="text-xs font-medium text-slate-700 dark:text-zinc-300">
                Password-Protected PDF
              </p>
              <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-1">
                Open to enter password.
              </p>
            </div>
          ) : !file.isValid ? (
            <div className="p-5 text-center">
              <AlertTriangle className="w-7 h-7 text-rose-500 mx-auto mb-2" />
              <p className="text-xs font-medium text-rose-600 dark:text-rose-400">
                Invalid or Corrupt PDF
              </p>
            </div>
          ) : blobUrl ? (
            <img
              src={blobUrl}
              alt={`${file.fileName} page ${pageIdx + 1}`}
              className="max-w-full max-h-full object-contain bg-white"
            />
          ) : (
            <span className="text-xs text-slate-400">
              {loading ? 'Rendering page...' : 'No preview'}
            </span>
          )}
        </div>

        {/* Page stepper */}
        {totalPages > 1 && !file.isEncrypted && file.isValid && (
          <div className="mt-2.5 inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-slate-100 dark:bg-zinc-800 text-xs text-slate-700 dark:text-zinc-300">
            <button
              type="button"
              aria-label="Previous preview page"
              title="Previous page"
              disabled={pageIdx <= 0}
              onClick={() => setPageIdx((p) => Math.max(0, p - 1))}
              className="disabled:opacity-35 hover:text-rose-600"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <span className="tabular-nums">
              {pageIdx + 1} / {totalPages}
            </span>
            <button
              type="button"
              aria-label="Next preview page"
              title="Next page"
              disabled={pageIdx >= totalPages - 1}
              onClick={() => setPageIdx((p) => Math.min(totalPages - 1, p + 1))}
              className="disabled:opacity-35 hover:text-rose-600"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* File details */}
        <div className="w-full mt-4 space-y-1.5 text-xs">
          <p
            className="font-semibold text-slate-900 dark:text-zinc-100 break-words"
            title={file.fileName}
          >
            {file.fileName}
          </p>
          {file.title && file.title !== file.fileName && (
            <p className="text-slate-500 dark:text-zinc-400 truncate">
              Title: {file.title}
            </p>
          )}
          {file.author && (
            <p className="text-slate-500 dark:text-zinc-400 truncate">
              Author: {file.author}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-1.5 text-slate-500 dark:text-zinc-400">
            <span>{formatFileSize(file.fileSize)}</span>
            {file.pageCount !== null && (
              <>
                <span>•</span>
                <span>
                  {file.pageCount} page{file.pageCount === 1 ? '' : 's'}
                </span>
              </>
            )}
            {modifiedLabel && (
              <>
                <span>•</span>
                <span>{modifiedLabel}</span>
              </>
            )}
          </div>
          <p
            className="text-[11px] text-slate-400 dark:text-zinc-500 truncate"
            title={file.parentDir}
          >
            {file.parentDir}
          </p>
        </div>
      </div>

      {/* Quick Launch Footer (kept minimal: Open in Viewer + Edit PDF) */}
      <div className="p-3 border-t border-slate-200 dark:border-zinc-800 space-y-2">
        <button
          type="button"
          onClick={() => openPdfInViewer(file.path, { initialPage: pageIdx })}
          className="w-full inline-flex items-center justify-center gap-2 py-2 rounded-lg text-xs font-medium bg-rose-600 hover:bg-rose-700 text-white transition-colors"
        >
          <Eye className="w-3.5 h-3.5" />
          <span>Open in Viewer</span>
        </button>
        <button
          type="button"
          onClick={() => openTool('edit', [file.path])}
          className="w-full inline-flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-200 transition-colors"
        >
          <FilePenLine className="w-3.5 h-3.5" />
          <span>Edit PDF</span>
        </button>
      </div>
    </aside>
  );
}
