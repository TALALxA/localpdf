import { useState } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  Eye,
  FileDown,
  FilePenLine,
  KeyRound,
  LayoutPanelTop,
  Lock,
  ShieldAlert,
  X,
} from 'lucide-react';
import { formatFileSize } from '../../lib/format';
import { revealInExplorer } from '../../lib/ipc';
import type { SafeSaveError, SafeSaveOutcome, ToolId } from '../../lib/types';
import { useAppStore } from '../../stores/appStore';
import { LazyPdfThumbnail } from '../common/LazyPdfThumbnail';
import { ConfirmModal } from '../common/Modal';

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
  const normRot = ((extraRotationDegrees % 360) + 360) % 360;

  return (
    <LazyPdfThumbnail
      docPath={docPath}
      password={password}
      pageIndex={pageIndex}
      targetWidthPx={210}
      eager={pageIndex < 12}
      alt={`Page ${pageIndex + 1}`}
      className="w-full aspect-[1/1.36] rounded-lg bg-slate-100 dark:bg-zinc-950 border border-slate-200/80 dark:border-zinc-800 flex items-center justify-center overflow-hidden p-1.5"
      imgClassName="max-w-full max-h-full object-contain bg-white shadow-2xs transition-transform duration-150"
      imgStyle={{
        transform: normRot ? `rotate(${normRot}deg)` : undefined,
      }}
    />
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
            {errorMessage || 'Enter the document password to continue.'}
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
            aria-label="Remove file"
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
  currentTool,
  onDismiss,
}: {
  outcome?: SafeSaveOutcome | null;
  multiSummary?: { outputDir: string; count: number } | null;
  currentTool?: ToolId;
  onDismiss: () => void;
}) {
  const openPdfInViewer = useAppStore((s) => s.openPdfInViewer);
  const openTool = useAppStore((s) => s.openTool);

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
                  ? ' • Previous version moved to Recycle Bin'
                  : ''}
              </p>
            </>
          ) : multiSummary ? (
            <>
              <p className="text-xs font-semibold text-slate-900 dark:text-zinc-100 truncate">
                Saved {multiSummary.count}{' '}
                {currentTool === 'compress'
                  ? 'compressed PDF files'
                  : 'split PDF files'}
              </p>
              <p className="text-[11px] text-slate-600 dark:text-zinc-300 mt-0.5 truncate">
                Output folder: {multiSummary.outputDir}
              </p>
            </>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
        {outcome && (
          <button
            type="button"
            onClick={() =>
              openPdfInViewer(outcome.savedPath, { forceReload: true })
            }
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-600 hover:bg-emerald-700 text-white"
          >
            <Eye className="w-3.5 h-3.5" />
            <span>Open in Viewer</span>
          </button>
        )}
        {outcome && currentTool !== 'edit' && (
          <button
            type="button"
            onClick={() => openTool('edit', [outcome.savedPath])}
            title="Edit saved PDF"
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 hover:border-violet-500/60 text-violet-600 dark:text-violet-400"
          >
            <FilePenLine className="w-3.5 h-3.5" />
            <span>Edit</span>
          </button>
        )}
        {outcome && currentTool !== 'organize' && (
          <button
            type="button"
            onClick={() => openTool('organize', [outcome.savedPath])}
            title="Organize saved PDF pages"
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 hover:border-sky-500/60 text-sky-600 dark:text-sky-400"
          >
            <LayoutPanelTop className="w-3.5 h-3.5" />
            <span>Organize</span>
          </button>
        )}
        {outcome && currentTool !== 'compress' && (
          <button
            type="button"
            onClick={() => openTool('compress', [outcome.savedPath])}
            title="Compress saved PDF"
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 hover:border-emerald-500/60 text-emerald-600 dark:text-emerald-400"
          >
            <FileDown className="w-3.5 h-3.5" />
            <span>Compress</span>
          </button>
        )}
        <button
          type="button"
          onClick={() =>
            revealInExplorer(
              outcome ? outcome.savedPath : (multiSummary?.outputDir ?? '')
            )
          }
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200"
        >
          <ExternalLink className="w-3.5 h-3.5" />
          <span>Show in Explorer</span>
        </button>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss save banner"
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
          aria-label="Dismiss error banner"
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
    <ConfirmModal
      title="Replace Original PDF?"
      message={
        <>
          This will replace <span className="font-semibold">{fileName}</span>{' '}
          with your updated version. The previous file will be moved to the{' '}
          <span className="font-semibold">Recycle Bin</span> so you can restore
          it if needed.
        </>
      }
      confirmLabel="Replace Original"
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
