import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  Eye,
  KeyRound,
  Lock,
  ShieldAlert,
  X,
} from 'lucide-react';
import { renderPdfPageBlobUrl, revealInExplorer } from '../../lib/ipc';
import type { SafeSaveError, SafeSaveOutcome } from '../../lib/types';
import { useAppStore } from '../../stores/appStore';
import { formatFileSize } from '../browser/QuickPreviewPane';

/**
 * Client-side 1-based page range validator/parser mirroring Rust's `parse_page_ranges`.
 */
export function parsePageRangesClient(
  expr: string,
  totalPages: number
): { ok: true; ranges: [number, number][]; pages0: number[] } | { ok: false; error: string } {
  if (totalPages <= 0) {
    return { ok: false, error: 'Document has 0 pages.' };
  }
  const trimmed = expr.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter at least one page or range (e.g. 1-3, 5).' };
  }

  const ranges: [number, number][] = [];
  const pages0: number[] = [];

  for (const rawPart of trimmed.split(',')) {
    const part = rawPart.trim();
    if (!part) {
      return { ok: false, error: 'Empty entry near comma.' };
    }
    if (part.includes('-')) {
      const pieces = part.split('-');
      if (pieces.length !== 2) {
        return { ok: false, error: `Invalid range '${part}'.` };
      }
      const start = Number(pieces[0].trim());
      const end = Number(pieces[1].trim());
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        pieces[0].trim() === '' ||
        pieces[1].trim() === ''
      ) {
        return { ok: false, error: `Invalid page numbers in '${part}'.` };
      }
      if (start < 1 || end < 1) {
        return { ok: false, error: 'Page numbers start at 1.' };
      }
      if (start > end) {
        return {
          ok: false,
          error: `Range '${part}' is reversed (${start} > ${end}).`,
        };
      }
      if (end > totalPages) {
        return {
          ok: false,
          error: `Range '${part}' exceeds ${totalPages} page(s).`,
        };
      }
      ranges.push([start, end]);
      for (let p = start; p <= end; p++) {
        pages0.push(p - 1);
      }
    } else {
      const page = Number(part);
      if (!Number.isInteger(page)) {
        return { ok: false, error: `Invalid page number '${part}'.` };
      }
      if (page < 1) {
        return { ok: false, error: 'Page numbers start at 1.' };
      }
      if (page > totalPages) {
        return {
          ok: false,
          error: `Page ${page} exceeds ${totalPages} page(s).`,
        };
      }
      ranges.push([page, page]);
      pages0.push(page - 1);
    }
  }

  return { ok: true, ranges, pages0 };
}

/**
 * Lazy-loaded page thumbnail with instant CSS rotation preview.
 */
export function LazyPageThumbnail({
  docPath,
  password,
  pageIndex,
  extraRotationDegrees = 0,
}: {
  docPath: string;
  password?: string;
  pageIndex: number;
  extraRotationDegrees?: number;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(pageIndex < 12);
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (visible) return;
    const el = boxRef.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          obs.disconnect();
        }
      },
      { rootMargin: '300px 0px' }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let created: string | null = null;

    renderPdfPageBlobUrl(docPath, pageIndex, 210, password)
      .then((u) => {
        if (cancelled) {
          URL.revokeObjectURL(u);
          return;
        }
        created = u;
        setUrl(u);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [visible, docPath, pageIndex, password]);

  const normRot = ((extraRotationDegrees % 360) + 360) % 360;

  return (
    <div
      ref={boxRef}
      className="w-full aspect-[1/1.36] rounded-lg bg-slate-100 dark:bg-zinc-950 border border-slate-200/80 dark:border-zinc-800 flex items-center justify-center overflow-hidden p-1.5"
    >
      {url ? (
        <img
          src={url}
          alt={`Page ${pageIndex + 1}`}
          draggable={false}
          style={{
            transform: normRot ? `rotate(${normRot}deg)` : undefined,
          }}
          className="max-w-full max-h-full object-contain bg-white shadow-2xs transition-transform duration-150"
        />
      ) : (
        <span className="text-[11px] text-slate-400">p.{pageIndex + 1}</span>
      )}
    </div>
  );
}

/**
 * Inline password unlock box for encrypted PDFs loaded into a tool.
 */
export function InlinePasswordCard({
  fileName,
  errorMessage,
  onUnlock,
  onRemove,
}: {
  fileName: string;
  errorMessage: string | null;
  onUnlock: (password: string) => void;
  onRemove?: () => void;
}) {
  const [pwd, setPwd] = useState('');

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!pwd) return;
        const val = pwd;
        setPwd('');
        onUnlock(val);
      }}
      className="p-4 rounded-xl bg-amber-500/5 border border-amber-500/30 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <Lock className="w-4 h-4 text-amber-500 shrink-0" />
        <div className="min-w-0">
          <p className="text-xs font-semibold text-slate-900 dark:text-zinc-100 truncate">
            {fileName} is password-protected
          </p>
          <p className="text-[11px] text-slate-500 dark:text-zinc-400">
            {errorMessage || 'Unlock in memory to inspect and process its pages.'}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0 w-full sm:w-auto">
        <div className="relative flex-1 sm:w-44">
          <KeyRound className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="password"
            value={pwd}
            onChange={(e) => setPwd(e.target.value)}
            placeholder="Password"
            className="w-full pl-8 pr-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 focus:outline-none focus:border-rose-500"
          />
        </div>
        <button
          type="submit"
          className="px-3 py-1.5 rounded-lg text-xs font-medium bg-amber-600 hover:bg-amber-700 text-white"
        >
          Unlock
        </button>
        {onRemove && (
          <button
            type="button"
            onClick={onRemove}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200"
            title="Remove file"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>
    </form>
  );
}

/**
 * Success summary banner after saving output PDF(s).
 */
export function SaveSuccessBanner({
  outcome,
  multiSummary,
  onDismiss,
}: {
  outcome?: SafeSaveOutcome | null;
  multiSummary?: { outputDir: string; count: number } | null;
  onDismiss: () => void;
}) {
  const openPdfInViewer = useAppStore((s) => s.openPdfInViewer);

  if (!outcome && !multiSummary) return null;

  return (
    <div className="mb-5 p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
      <div className="flex items-start gap-2.5 min-w-0">
        <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
        <div className="min-w-0">
          {outcome ? (
            <>
              <p className="text-xs font-semibold text-slate-900 dark:text-zinc-100 truncate">
                Saved: {outcome.savedPath}
              </p>
              <p className="text-[11px] text-slate-600 dark:text-zinc-300 mt-0.5">
                {outcome.pageCount} page{outcome.pageCount === 1 ? '' : 's'} •{' '}
                {formatFileSize(outcome.fileSizeBytes)}
                {outcome.replacedOriginalToRecycleBin
                  ? ' • Previous original moved safely to Windows Recycle Bin'
                  : ' • Original file untouched'}
              </p>
            </>
          ) : multiSummary ? (
            <>
              <p className="text-xs font-semibold text-slate-900 dark:text-zinc-100 truncate">
                Saved {multiSummary.count} split PDF files
              </p>
              <p className="text-[11px] text-slate-600 dark:text-zinc-300 mt-0.5 truncate">
                Output folder: {multiSummary.outputDir}
              </p>
            </>
          ) : null}
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {outcome && (
          <button
            type="button"
            onClick={() => openPdfInViewer(outcome.savedPath)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-600 hover:bg-emerald-700 text-white"
          >
            <Eye className="w-3.5 h-3.5" />
            <span>Open in Viewer</span>
          </button>
        )}
        <button
          type="button"
          onClick={() =>
            revealInExplorer(
              outcome ? outcome.savedPath : (multiSummary?.outputDir ?? '')
            )
          }
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200"
        >
          <ExternalLink className="w-3.5 h-3.5" />
          <span>Show in Explorer</span>
        </button>
        <button
          type="button"
          onClick={onDismiss}
          className="p-1 text-slate-400 hover:text-slate-700"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}

/**
 * Error / Locked-file recovery alert banner.
 */
export function SaveErrorBanner({
  error,
  onRetryReplace,
  onFallbackSaveCopy,
  onDismiss,
}: {
  error: SafeSaveError | null;
  onRetryReplace?: () => void;
  onFallbackSaveCopy?: () => void;
  onDismiss: () => void;
}) {
  if (!error) return null;
  const isLocked = error.code === 'TARGET_LOCKED';

  return (
    <div className="mb-5 p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
      <div className="flex items-start gap-2.5 min-w-0">
        <ShieldAlert className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
        <div className="min-w-0">
          <p className="text-xs font-semibold text-rose-700 dark:text-rose-300">
            {isLocked ? 'File Open in Another App' : 'Operation Could Not Complete'}
          </p>
          <p className="text-xs text-slate-700 dark:text-zinc-300 mt-0.5">
            {error.message}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {isLocked && onRetryReplace && (
          <button
            type="button"
            onClick={onRetryReplace}
            className="px-3 py-1.5 rounded-lg text-xs font-medium bg-rose-600 hover:bg-rose-700 text-white"
          >
            Retry Replace
          </button>
        )}
        {isLocked && onFallbackSaveCopy && (
          <button
            type="button"
            onClick={onFallbackSaveCopy}
            className="px-3 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 text-slate-800 dark:text-zinc-100"
          >
            Save as Copy Instead
          </button>
        )}
        <button
          type="button"
          onClick={onDismiss}
          className="p-1 text-slate-400 hover:text-slate-700"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}

/**
 * Confirmation modal before explicitly replacing an original PDF via Windows Recycle Bin.
 */
export function ReplaceOriginalConfirmModal({
  fileName,
  onConfirm,
  onCancel,
}: {
  fileName: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[1px] flex items-center justify-center p-4">
      <div className="w-full max-w-md p-6 rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-xl">
        <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100">
          Replace Original PDF?
        </h3>
        <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-zinc-300">
          LocalPDF will first write and verify the updated PDF, move the
          existing <span className="font-semibold">{fileName}</span> to your{' '}
          <span className="font-semibold">Windows Recycle Bin</span> (so you can
          restore it anytime), and then swap the new version into place.
        </p>
        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-200"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="px-4 py-2 rounded-lg text-xs font-medium bg-rose-600 hover:bg-rose-700 text-white"
          >
            Replace Original (Backup to Recycle Bin)
          </button>
        </div>
      </div>
    </div>
  );
}
