import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Columns2,
  FileDown,
  FilePlus2,
  FolderOutput,
  Loader2,
  RefreshCw,
  Save,
  Scissors,
  Sparkles,
  Trash2,
  X,
  ZoomIn,
} from 'lucide-react';
import { formatFileSize } from '../../lib/format';
import {
  analyzeCompressBatch,
  cancelCompressAnalysis,
  getPdfDocumentInfo,
  normalizeSaveError,
  pickFolder,
  pickPdfFiles,
  pickSavePdfDestination,
  renderCompressedPreviewBlobUrl,
  renderPdfPageBlobUrl,
  saveCompressedBatch,
  saveCompressedSingle,
  suggestOutputCopyPath,
} from '../../lib/ipc';
import type {
  CompressionAnalysisItem,
  CompressionMode,
  PdfDocumentInfo,
  SafeSaveError,
  SafeSaveOutcome,
} from '../../lib/types';
import { useAppStore } from '../../stores/appStore';
import { Modal } from '../common/Modal';
import { ToastBanner, useToast } from '../common/ToastBanner';
import {
  InlinePasswordCard,
  ReplaceOriginalConfirmModal,
  SaveErrorBanner,
  SaveSuccessBanner,
} from './ToolCommon';

interface QueuedCompressFile {
  path: string;
  password?: string;
  info: PdfDocumentInfo;
}

type PresetTab = 'highQuality' | 'balanced' | 'maximum' | 'targetMaxMb';

function SideBySideCompareModal({
  file,
  analysis,
  onClose,
}: {
  file: QueuedCompressFile;
  analysis: CompressionAnalysisItem;
  onClose: () => void;
}) {
  const titleId = useId();
  const [pageIdx, setPageIdx] = useState(0);
  const [zoomPx, setZoomPx] = useState<850 | 1250 | 1750>(1250);
  const [origUrl, setOrigUrl] = useState<string | null>(null);
  const [compUrl, setCompUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const origUrlRef = useRef<string | null>(null);
  const compUrlRef = useRef<string | null>(null);
  const leftPaneRef = useRef<HTMLDivElement | null>(null);
  const rightPaneRef = useRef<HTMLDivElement | null>(null);
  const syncingScrollRef = useRef<'left' | 'right' | null>(null);

  const handlePaneScroll = (source: 'left' | 'right') => {
    if (syncingScrollRef.current && syncingScrollRef.current !== source) {
      return;
    }
    const from = source === 'left' ? leftPaneRef.current : rightPaneRef.current;
    const to = source === 'left' ? rightPaneRef.current : leftPaneRef.current;
    if (!from || !to) return;
    syncingScrollRef.current = source;
    to.scrollTop = from.scrollTop;
    to.scrollLeft = from.scrollLeft;
    requestAnimationFrame(() => {
      if (syncingScrollRef.current === source) {
        syncingScrollRef.current = null;
      }
    });
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    Promise.allSettled([
      renderPdfPageBlobUrl(file.path, pageIdx, zoomPx, file.password),
      renderCompressedPreviewBlobUrl(analysis.previewId, pageIdx, zoomPx),
    ]).then(([origRes, compRes]) => {
      const oUrl = origRes.status === 'fulfilled' ? origRes.value : null;
      const cUrl = compRes.status === 'fulfilled' ? compRes.value : null;
      if (cancelled || !oUrl || !cUrl) {
        if (oUrl) URL.revokeObjectURL(oUrl);
        if (cUrl) URL.revokeObjectURL(cUrl);
        if (!cancelled) setLoading(false);
        return;
      }
      const prevO = origUrlRef.current;
      const prevC = compUrlRef.current;
      origUrlRef.current = oUrl;
      compUrlRef.current = cUrl;
      setOrigUrl(oUrl);
      setCompUrl(cUrl);
      if (prevO && prevO !== oUrl) URL.revokeObjectURL(prevO);
      if (prevC && prevC !== cUrl) URL.revokeObjectURL(prevC);
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [file.path, file.password, analysis.previewId, pageIdx, zoomPx]);

  useEffect(() => {
    return () => {
      if (origUrlRef.current) {
        URL.revokeObjectURL(origUrlRef.current);
        origUrlRef.current = null;
      }
      if (compUrlRef.current) {
        URL.revokeObjectURL(compUrlRef.current);
        compUrlRef.current = null;
      }
    };
  }, []);

  return (
    <Modal
      onClose={onClose}
      labelledBy={titleId}
      backdropClassName="bg-black/55 backdrop-blur-[2px] p-5"
      containerClassName="w-full max-w-6xl h-[86vh] rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl flex flex-col overflow-hidden"
    >
      {/* Top bar */}
      <div className="h-13 px-5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-4 shrink-0">
        <div className="min-w-0">
          <h3
            id={titleId}
            className="text-sm font-bold text-slate-900 dark:text-zinc-100 truncate"
          >
            Visual Quality Preview — {analysis.fileName}
          </h3>
          <p className="text-[11px] text-slate-500 dark:text-zinc-400">
            {formatFileSize(analysis.originalBytes)} →{' '}
            {formatFileSize(analysis.compressedBytes)} (
            {analysis.alreadyOptimal
              ? '0% change'
              : `-${analysis.savedPercent.toFixed(1)}%`}
            )
          </p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          {analysis.pageCount > 1 && (
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-zinc-800 text-xs">
              <button
                type="button"
                aria-label="Previous preview page"
                disabled={pageIdx <= 0}
                onClick={() => setPageIdx((p) => Math.max(0, p - 1))}
                className="disabled:opacity-35"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <span className="tabular-nums font-medium">
                Page {pageIdx + 1} / {analysis.pageCount}
              </span>
              <button
                type="button"
                aria-label="Next preview page"
                disabled={pageIdx >= analysis.pageCount - 1}
                onClick={() =>
                  setPageIdx((p) => Math.min(analysis.pageCount - 1, p + 1))
                }
                className="disabled:opacity-35"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <div className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-slate-100 dark:bg-zinc-800 text-xs">
            <ZoomIn className="w-3.5 h-3.5 text-slate-400 ml-1.5" />
            {(
              [
                [850, '100%'],
                [1250, '150%'],
                [1750, '200%'],
              ] as const
            ).map(([px, label]) => (
              <button
                key={px}
                type="button"
                onClick={() => setZoomPx(px)}
                className={`px-2 py-1 rounded font-medium ${
                  zoomPx === px
                    ? 'bg-white dark:bg-zinc-700 text-slate-900 dark:text-zinc-100 shadow-2xs'
                    : 'text-slate-500 dark:text-zinc-400'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close visual comparison"
            className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-zinc-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Synchronized side-by-side comparison panes */}
      <div className="flex-1 grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-slate-200 dark:divide-zinc-800 overflow-hidden bg-slate-100 dark:bg-zinc-950">
        <div className="flex flex-col overflow-hidden">
          <div className="px-4 py-2 bg-white/80 dark:bg-zinc-900/80 border-b border-slate-200 dark:border-zinc-800 text-xs font-semibold flex items-center justify-between">
            <span>Before (Original)</span>
            <span className="text-slate-500">
              {formatFileSize(analysis.originalBytes)}
            </span>
          </div>
          <div
            ref={leftPaneRef}
            onScroll={() => handlePaneScroll('left')}
            className="flex-1 overflow-auto p-4 flex items-start justify-center"
          >
            {origUrl ? (
              <img
                src={origUrl}
                alt="Original page"
                className="max-w-none bg-white shadow-md border border-slate-200 dark:border-zinc-800"
                style={{ width: `${Math.round(zoomPx * 0.52)}px` }}
              />
            ) : (
              <span className="text-xs text-slate-400 mt-10">
                {loading ? 'Rendering original...' : 'Unavailable'}
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-col overflow-hidden">
          <div className="px-4 py-2 bg-white/80 dark:bg-zinc-900/80 border-b border-slate-200 dark:border-zinc-800 text-xs font-semibold flex items-center justify-between">
            <span className="text-emerald-700 dark:text-emerald-400">
              After (Compressed)
            </span>
            <span className="text-emerald-700 dark:text-emerald-400">
              {formatFileSize(analysis.compressedBytes)}
              {!analysis.alreadyOptimal &&
                ` (-${analysis.savedPercent.toFixed(1)}%)`}
            </span>
          </div>
          <div
            ref={rightPaneRef}
            onScroll={() => handlePaneScroll('right')}
            className="flex-1 overflow-auto p-4 flex items-start justify-center"
          >
            {compUrl ? (
              <img
                src={compUrl}
                alt="Compressed page"
                className="max-w-none bg-white shadow-md border border-slate-200 dark:border-zinc-800"
                style={{ width: `${Math.round(zoomPx * 0.52)}px` }}
              />
            ) : (
              <span className="text-xs text-slate-400 mt-10">
                {loading ? 'Rendering compressed...' : 'Unavailable'}
              </span>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}

export function CompressTool() {
  const queuedToolPaths = useAppStore((s) => s.queuedToolPaths);
  const queuedToolPassword = useAppStore((s) => s.queuedToolPassword);
  const queuedToolSeq = useAppStore((s) => s.queuedToolSeq);
  const clearQueuedToolPaths = useAppStore((s) => s.clearQueuedToolPaths);
  const navigate = useAppStore((s) => s.navigate);
  const openTool = useAppStore((s) => s.openTool);

  const [files, setFiles] = useState<QueuedCompressFile[]>([]);
  const [presetTab, setPresetTab] = useState<PresetTab>('balanced');
  const [targetMb, setTargetMb] = useState<number>(2.0);
  const [targetMbInput, setTargetMbInput] = useState<string>('2');

  const [analyses, setAnalyses] = useState<
    Record<string, CompressionAnalysisItem>
  >({});
  const [analyzing, setAnalyzing] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);

  const [compareTargetPath, setCompareTargetPath] = useState<string | null>(
    null
  );
  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [singleOutcome, setSingleOutcome] = useState<SafeSaveOutcome | null>(
    null
  );
  const [batchSummary, setBatchSummary] = useState<{
    outputDir: string;
    count: number;
  } | null>(null);
  const [saveError, setSaveError] = useState<SafeSaveError | null>(null);
  const [cancelGuardActive, setCancelGuardActive] = useState(false);
  const { message: notice, show: showNotice, dismiss: dismissNotice } =
    useToast();

  const loadedPathsRef = useRef<Set<string>>(new Set());
  const runIdRef = useRef(0);
  const analyzingRef = useRef(false);
  const cancelGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );

  const clearCancelGuard = () => {
    if (cancelGuardTimerRef.current !== null) {
      clearTimeout(cancelGuardTimerRef.current);
      cancelGuardTimerRef.current = null;
    }
    setCancelGuardActive(false);
  };

  const cancelActiveCompression = (clearResults = true) => {
    runIdRef.current += 1;
    clearCancelGuard();
    if (analyzingRef.current) {
      analyzingRef.current = false;
      setAnalyzing(false);
      setBatchProgress(null);
      void cancelCompressAnalysis();
    }
    if (clearResults) {
      setAnalyses({});
      setCompareTargetPath(null);
    }
  };

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      analyzingRef.current = false;
      if (cancelGuardTimerRef.current !== null) {
        clearTimeout(cancelGuardTimerRef.current);
        cancelGuardTimerRef.current = null;
      }
      void cancelCompressAnalysis();
    };
  }, []);

  const appendPaths = async (paths: string[], initialPassword?: string) => {
    const added: QueuedCompressFile[] = [];
    const skippedNames: string[] = [];
    for (let i = 0; i < paths.length; i++) {
      const p = paths[i];
      const key = p.toLowerCase();
      if (loadedPathsRef.current.has(key)) {
        const name = p.split(/[\\/]/).pop() ?? p;
        skippedNames.push(name);
        continue;
      }
      loadedPathsRef.current.add(key);
      const pwd = i === 0 ? initialPassword : undefined;
      try {
        const info = await getPdfDocumentInfo(p, pwd, false);
        added.push({
          path: p,
          info,
          password: info.needsPassword ? undefined : pwd,
        });
      } catch (err) {
        loadedPathsRef.current.delete(key);
        setSaveError(normalizeSaveError(err));
      }
    }
    if (skippedNames.length === 1) {
      showNotice(`"${skippedNames[0]}" is already in the list.`);
    } else if (skippedNames.length > 1) {
      showNotice(`${skippedNames.length} files are already in the list.`);
    }
    if (added.length > 0) {
      cancelActiveCompression(false);
      setSingleOutcome(null);
      setBatchSummary(null);
      setSaveError(null);
      setFiles((prev) => [...prev, ...added]);
    }
  };

  useEffect(() => {
    if (queuedToolPaths.length > 0) {
      const batch = [...queuedToolPaths];
      const pwd = queuedToolPassword;
      clearQueuedToolPaths();
      void appendPaths(batch, pwd);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedToolSeq]);

  const activeMode: CompressionMode = useMemo(() => {
    if (presetTab === 'highQuality') return { kind: 'highQuality' };
    if (presetTab === 'maximum') return { kind: 'maximum' };
    if (presetTab === 'targetMaxMb') {
      return { kind: 'targetMaxMb', maxMb: Math.max(0.2, targetMb || 2.0) };
    }
    return { kind: 'balanced' };
  }, [presetTab, targetMb]);

  const activeModeLabel = useMemo(() => {
    if (presetTab === 'highQuality') return 'High Quality';
    if (presetTab === 'maximum') return 'Maximum';
    if (presetTab === 'targetMaxMb') {
      return `Target < ${Math.max(0.2, targetMb || 2.0)} MB`;
    }
    return 'Balanced';
  }, [presetTab, targetMb]);

  const unlockedFiles = useMemo(
    () => files.filter((f) => !f.info.needsPassword && !f.info.errorMessage),
    [files]
  );

  const handleSelectPreset = (nextPreset: PresetTab) => {
    if (nextPreset === presetTab) return;
    cancelActiveCompression(true);
    setSaveError(null);
    setSingleOutcome(null);
    setBatchSummary(null);
    setPresetTab(nextPreset);
  };

  const handleSelectTargetPresetMb = (mb: number) => {
    cancelActiveCompression(true);
    setSaveError(null);
    setSingleOutcome(null);
    setBatchSummary(null);
    setTargetMb(mb);
    setTargetMbInput(String(mb));
  };

  const handleStartCompress = async () => {
    if (unlockedFiles.length === 0 || saving) return;
    const myRunId = runIdRef.current + 1;
    runIdRef.current = myRunId;
    analyzingRef.current = true;

    if (cancelGuardTimerRef.current !== null) {
      clearTimeout(cancelGuardTimerRef.current);
    }
    setCancelGuardActive(true);
    cancelGuardTimerRef.current = setTimeout(() => {
      cancelGuardTimerRef.current = null;
      setCancelGuardActive(false);
    }, 500);

    setAnalyzing(true);
    setAnalyses({});
    setCompareTargetPath(null);
    setSaveError(null);
    setSingleOutcome(null);
    setBatchSummary(null);

    const total = unlockedFiles.length;
    setBatchProgress({ current: 1, total });

    try {
      for (let i = 0; i < unlockedFiles.length; i++) {
        if (runIdRef.current !== myRunId) return;
        setBatchProgress({ current: i + 1, total });
        const f = unlockedFiles[i];
        const items = await analyzeCompressBatch(
          [{ path: f.path, password: f.password ?? null }],
          activeMode
        );
        if (runIdRef.current !== myRunId) return;
        if (items[0]) {
          const item = items[0];
          setAnalyses((prev) => ({
            ...prev,
            [item.sourcePath.toLowerCase()]: item,
          }));
        }
      }
      if (runIdRef.current !== myRunId) return;
      analyzingRef.current = false;
      clearCancelGuard();
      setBatchProgress(null);
      setAnalyzing(false);
    } catch (err) {
      if (runIdRef.current !== myRunId) return;
      analyzingRef.current = false;
      clearCancelGuard();
      setBatchProgress(null);
      setAnalyzing(false);
      const normalized = normalizeSaveError(err);
      if (normalized.code === 'CANCELLED') return;
      setSaveError(normalized);
    }
  };

  const findAnalysis = (filePath: string): CompressionAnalysisItem | undefined =>
    analyses[filePath.toLowerCase()];

  const handlePickMore = async () => {
    const picked = await pickPdfFiles(true);
    if (picked.length > 0) {
      await appendPaths(picked);
    }
  };

  const handleClearAll = () => {
    cancelActiveCompression(true);
    loadedPathsRef.current.clear();
    setFiles([]);
    setSingleOutcome(null);
    setBatchSummary(null);
    setSaveError(null);
  };

  const handleUnlockFile = async (path: string, pwd: string) => {
    const info = await getPdfDocumentInfo(path, pwd, false);
    if (!info.needsPassword) {
      cancelActiveCompression(false);
    }
    setFiles((prev) =>
      prev.map((f) =>
        f.path === path
          ? {
              ...f,
              password: info.needsPassword ? undefined : pwd,
              info,
            }
          : f
      )
    );
  };

  const handleRemoveFile = (path: string) => {
    const key = path.toLowerCase();
    loadedPathsRef.current.delete(key);
    if (analyzingRef.current) {
      cancelActiveCompression(true);
    } else {
      setAnalyses((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      if (compareTargetPath === path) {
        setCompareTargetPath(null);
      }
    }
    setFiles((prev) => prev.filter((f) => f.path !== path));
  };

  const handleSaveSingleCopy = async (file: QueuedCompressFile) => {
    const analysis = findAnalysis(file.path);
    if (!analysis) return;
    setSaveError(null);
    setSingleOutcome(null);
    setBatchSummary(null);

    const suggested = await suggestOutputCopyPath(file.path, '_compressed');
    const chosen = await pickSavePdfDestination(
      suggested,
      'Save Compressed PDF Copy'
    );
    if (!chosen) return;

    setSaving(true);
    try {
      const outcome = await saveCompressedSingle({
        previewId: analysis.previewId,
        source: { path: file.path, password: file.password ?? null },
        mode: activeMode,
        destinationPath: chosen,
      });
      setSingleOutcome(outcome);
    } catch (err) {
      setSaveError(normalizeSaveError(err));
    } finally {
      setSaving(false);
    }
  };

  const executeReplaceOriginalSingle = async () => {
    if (files.length !== 1) return;
    const file = files[0];
    const analysis = findAnalysis(file.path);
    if (!analysis) return;

    setConfirmReplaceOpen(false);
    setSaveError(null);
    setSingleOutcome(null);
    setSaving(true);

    try {
      const outcome = await saveCompressedSingle({
        previewId: analysis.previewId,
        source: { path: file.path, password: file.password ?? null },
        mode: activeMode,
        replaceOriginalPath: file.path,
      });
      const refreshedInfo = await getPdfDocumentInfo(
        file.path,
        file.password,
        false
      );
      setFiles([{ ...file, info: refreshedInfo }]);
      setAnalyses({});
      setCompareTargetPath(null);
      setSingleOutcome(outcome);
    } catch (err) {
      setSaveError(normalizeSaveError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveBatchToFolder = async () => {
    const readyItems = unlockedFiles
      .map((f) => {
        const a = findAnalysis(f.path);
        return a
          ? {
              previewId: a.previewId,
              source: { path: f.path, password: f.password ?? null },
            }
          : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    if (readyItems.length === 0) return;

    const dir = await pickFolder('Choose Destination Folder for Compressed PDFs');
    if (!dir) return;

    setSaveError(null);
    setSingleOutcome(null);
    setBatchSummary(null);
    setSaving(true);

    try {
      const outcomes = await saveCompressedBatch({
        items: readyItems,
        mode: activeMode,
        outputDir: dir,
      });
      setBatchSummary({ outputDir: dir, count: outcomes.length });
    } catch (err) {
      setSaveError(normalizeSaveError(err));
    } finally {
      setSaving(false);
    }
  };

  const hasCompleteAnalysis =
    unlockedFiles.length > 0 &&
    unlockedFiles.every((f) => Boolean(analyses[f.path.toLowerCase()]));

  const queuedOrigBytes = unlockedFiles.reduce(
    (acc, f) => acc + f.info.fileSizeBytes,
    0
  );
  const totalOrigBytes = Object.values(analyses).reduce(
    (acc, a) => acc + a.originalBytes,
    0
  );
  const totalCompBytes = Object.values(analyses).reduce(
    (acc, a) => acc + a.compressedBytes,
    0
  );
  const totalSavedPct =
    totalOrigBytes > 0 && totalCompBytes < totalOrigBytes
      ? ((totalOrigBytes - totalCompBytes) / totalOrigBytes) * 100
      : 0;

  const compareFile = files.find((f) => f.path === compareTargetPath) ?? null;
  const compareAnalysis = compareFile ? findAnalysis(compareFile.path) : null;

  return (
    <div className="max-w-5xl mx-auto px-6 py-7">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 mb-5">
        <div>
          <button
            type="button"
            onClick={() => navigate('hub')}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-100 mb-2"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to Tools</span>
          </button>
          <h1 className="text-xl font-bold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
            <FileDown className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
            <span>Compress PDF</span>
          </h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            Reduce file size while keeping text clear and readable.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {files.length > 0 && (
            <button
              type="button"
              onClick={handleClearAll}
              className="px-3 py-2 rounded-lg text-xs font-medium text-slate-500 hover:text-rose-600 hover:bg-rose-500/10 transition-colors"
            >
              Clear All
            </button>
          )}
          <button
            type="button"
            onClick={handlePickMore}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 hover:border-emerald-500/60 text-slate-800 dark:text-zinc-100 transition-colors"
          >
            <FilePlus2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            <span>Add PDFs</span>
          </button>
        </div>
      </div>

      <SaveSuccessBanner
        outcome={singleOutcome}
        multiSummary={batchSummary}
        currentTool="compress"
        onDismiss={() => {
          setSingleOutcome(null);
          setBatchSummary(null);
        }}
      />
      <SaveErrorBanner
        error={saveError}
        onRetryReplace={
          files.length === 1 ? executeReplaceOriginalSingle : undefined
        }
        onFallbackSaveCopy={
          files.length === 1 ? () => handleSaveSingleCopy(files[0]) : undefined
        }
        onDismiss={() => setSaveError(null)}
      />

      {/* Compression Presets */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
        {(
          [
            {
              id: 'highQuality' as const,
              title: 'High Quality',
              desc: 'Keeps sharp photo and image detail',
            },
            {
              id: 'balanced' as const,
              title: 'Balanced',
              badge: 'Recommended',
              desc: 'Good balance of smaller size and clarity',
            },
            {
              id: 'maximum' as const,
              title: 'Maximum',
              desc: 'Smallest file size for email and sharing',
            },
            {
              id: 'targetMaxMb' as const,
              title: 'Target Size',
              badge: '< 2 MB',
              desc: 'Fit under a specific file size limit',
            },
          ] as const
        ).map((opt) => {
          const active = presetTab === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              aria-pressed={active}
              onClick={() => handleSelectPreset(opt.id)}
              className={`text-left p-3.5 rounded-xl border transition-all ${
                active
                  ? 'bg-emerald-500/10 border-emerald-500 ring-1 ring-emerald-500'
                  : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700'
              }`}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="text-xs font-bold text-slate-900 dark:text-zinc-100">
                  {opt.title}
                </span>
                {'badge' in opt && opt.badge && (
                  <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                    {opt.badge}
                  </span>
                )}
              </div>
              <p className="mt-1 text-[11px] text-slate-500 dark:text-zinc-400">
                {opt.desc}
              </p>
            </button>
          );
        })}
      </div>

      {/* Target MB Selector Bar */}
      {presetTab === 'targetMaxMb' && (
        <div className="mb-5 p-3.5 rounded-xl bg-white dark:bg-zinc-900 border border-emerald-500/30 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="font-medium text-slate-800 dark:text-zinc-200">
              Maximum file size:
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {[1, 2, 5, 10].map((mb) => (
              <button
                key={mb}
                type="button"
                onClick={() => handleSelectTargetPresetMb(mb)}
                className={`px-2.5 py-1 rounded-lg font-semibold border transition-colors ${
                  targetMb === mb
                    ? 'bg-emerald-600 text-white border-emerald-600'
                    : 'bg-slate-100 dark:bg-zinc-800 border-transparent text-slate-700 dark:text-zinc-300'
                }`}
              >
                &lt; {mb} MB
              </button>
            ))}

            <div className="inline-flex items-center gap-1.5 ml-1">
              <input
                type="number"
                aria-label="Custom maximum file size in megabytes"
                step="0.25"
                min="0.25"
                max="200"
                value={targetMbInput}
                onChange={(e) => {
                  const raw = e.target.value;
                  setTargetMbInput(raw);
                  const parsed = parseFloat(raw);
                  if (Number.isFinite(parsed) && parsed >= 0.2) {
                    cancelActiveCompression(true);
                    setSaveError(null);
                    setSingleOutcome(null);
                    setBatchSummary(null);
                    setTargetMb(Math.min(200, parsed));
                  }
                }}
                onBlur={() => {
                  const parsed = parseFloat(targetMbInput);
                  const clamped =
                    Number.isFinite(parsed) && parsed >= 0.2
                      ? Math.min(200, parsed)
                      : targetMb;
                  setTargetMb(clamped);
                  setTargetMbInput(String(clamped));
                }}
                className="w-20 px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 text-right tabular-nums focus:outline-none focus:border-emerald-500"
              />
              <span className="text-slate-500">MB</span>
            </div>
          </div>
        </div>
      )}

      {/* Queued Files & Live Before/After Results */}
      {files.length === 0 ? (
        <div
          role="button"
          tabIndex={0}
          onClick={handlePickMore}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              void handlePickMore();
            }
          }}
          className="p-14 rounded-2xl border-2 border-dashed border-slate-300 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/40 hover:border-emerald-500/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60 text-center cursor-pointer transition-colors"
        >
          <FileDown className="w-9 h-9 text-emerald-500 mx-auto mb-3" />
          <p className="text-sm font-semibold text-slate-800 dark:text-zinc-200">
            Select or drop one or more PDF files to compress
          </p>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1">
            Preview exact size savings and compare visual quality side-by-side
            before saving.
          </p>
        </div>
      ) : (
        <>
          <div className="space-y-3">
            {files.map((f) => {
              if (f.info.needsPassword) {
                return (
                  <InlinePasswordCard
                    key={f.path}
                    fileName={f.info.fileName}
                    errorMessage={f.info.errorMessage}
                    onUnlock={(pwd) => handleUnlockFile(f.path, pwd)}
                    onRemove={() => handleRemoveFile(f.path)}
                  />
                );
              }

              const analysis = findAnalysis(f.path);

              return (
                <div
                  key={f.path}
                  className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-2xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-bold text-slate-900 dark:text-zinc-100 truncate">
                        {f.info.fileName}
                      </span>
                      <span className="text-[11px] text-slate-400">
                        {f.info.pages.length}p
                      </span>

                      {analyzing && !analysis && (
                        <span className="px-2 py-0.5 rounded-full text-[11px] bg-slate-100 dark:bg-zinc-800 text-slate-500">
                          Optimizing...
                        </span>
                      )}

                      {analysis && (
                        <>
                          {analysis.alreadyOptimal ? (
                            <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                              Already optimally compressed
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                              -{analysis.savedPercent.toFixed(1)}%
                            </span>
                          )}

                          {analysis.targetCeilingBytes !== null &&
                            (analysis.reachedTarget ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
                                <CheckCircle2 className="w-3 h-3" />
                                Under {targetMb} MB
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300">
                                Smallest readable size:{' '}
                                {formatFileSize(analysis.compressedBytes)}
                              </span>
                            ))}
                        </>
                      )}
                    </div>

                    {analysis ? (
                      <p className="mt-1 text-xs text-slate-600 dark:text-zinc-300 tabular-nums">
                        {formatFileSize(analysis.originalBytes)} →{' '}
                        <span className="font-semibold text-slate-900 dark:text-zinc-100">
                          {formatFileSize(analysis.compressedBytes)}
                        </span>
                        {!analysis.alreadyOptimal &&
                          ` (saved ${formatFileSize(analysis.savedBytes)})`}
                      </p>
                    ) : (
                      <p className="mt-1 text-xs text-slate-400">
                        {formatFileSize(f.info.fileSizeBytes)}
                      </p>
                    )}

                    {!analyzing &&
                      analysis &&
                      analysis.targetCeilingBytes !== null &&
                      !analysis.reachedTarget &&
                      analysis.pageCount > 1 && (
                        <button
                          type="button"
                          onClick={() => openTool('split', [f.path], f.password)}
                          className="mt-2 inline-flex items-center gap-1 text-[11px] font-medium text-rose-600 dark:text-rose-400 hover:underline"
                        >
                          <Scissors className="w-3 h-3" />
                          <span>
                            Still above {targetMb} MB? Split into smaller parts
                            instead →
                          </span>
                        </button>
                      )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {analysis && !analyzing && (
                      <button
                        type="button"
                        onClick={() => setCompareTargetPath(f.path)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-200 transition-colors"
                      >
                        <Columns2 className="w-3.5 h-3.5" />
                        <span>Compare Quality</span>
                      </button>
                    )}

                    {files.length > 1 && analysis && !analyzing && (
                      <button
                        type="button"
                        onClick={() => handleSaveSingleCopy(f)}
                        className="px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-600 hover:bg-emerald-700 text-white"
                      >
                        Save Copy
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => handleRemoveFile(f.path)}
                      aria-label={`Remove ${f.info.fileName}`}
                      title="Remove file"
                      className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-500/10"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Summary & Action Footer */}
          <div className="sticky bottom-4 z-20 mt-6 p-4 rounded-xl bg-white/95 dark:bg-zinc-900/95 backdrop-blur-sm border border-slate-200 dark:border-zinc-800 shadow-lg flex flex-wrap items-center justify-between gap-4">
            <div className="text-xs">
              {analyzing ? (
                <span className="inline-flex items-center gap-2 text-slate-600 dark:text-zinc-300 font-medium">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600 dark:text-emerald-400" />
                  <span>
                    {batchProgress && batchProgress.total > 1
                      ? `Compressing file ${batchProgress.current} of ${batchProgress.total} (${activeModeLabel})...`
                      : `Compressing (${activeModeLabel})...`}
                  </span>
                </span>
              ) : hasCompleteAnalysis ? (
                <span className="text-slate-700 dark:text-zinc-200">
                  Total:{' '}
                  <span className="font-semibold">
                    {formatFileSize(totalOrigBytes)} →{' '}
                    {formatFileSize(totalCompBytes)}
                  </span>{' '}
                  {totalSavedPct > 0 && (
                    <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                      (-{totalSavedPct.toFixed(1)}%)
                    </span>
                  )}
                </span>
              ) : unlockedFiles.length === 0 ? (
                <span className="text-slate-500 dark:text-zinc-400">
                  Unlock password-protected PDFs to compress.
                </span>
              ) : (
                <span className="text-slate-600 dark:text-zinc-300">
                  <span className="font-semibold text-slate-900 dark:text-zinc-100">
                    {unlockedFiles.length}{' '}
                    {unlockedFiles.length === 1 ? 'PDF' : 'PDFs'}
                  </span>{' '}
                  ({formatFileSize(queuedOrigBytes)}) · {activeModeLabel}
                </span>
              )}
            </div>

            {analyzing ? (
              <button
                type="button"
                disabled={cancelGuardActive}
                onClick={() => cancelActiveCompression(true)}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl text-xs font-semibold bg-slate-100 dark:bg-zinc-800 hover:bg-rose-500/15 hover:text-rose-600 dark:hover:text-rose-400 text-slate-700 dark:text-zinc-200 disabled:opacity-45 disabled:pointer-events-none transition-colors"
              >
                <X className="w-4 h-4" />
                <span>Cancel</span>
              </button>
            ) : !hasCompleteAnalysis ? (
              <button
                type="button"
                disabled={unlockedFiles.length === 0 || saving}
                onClick={() => void handleStartCompress()}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 text-white shadow-xs transition-colors"
              >
                <FileDown className="w-4 h-4" />
                <span>
                  {unlockedFiles.length > 1
                    ? `Compress ${unlockedFiles.length} PDFs`
                    : 'Compress PDF'}
                </span>
              </button>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleStartCompress()}
                  title="Run compression again"
                  className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-xl text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-200 disabled:opacity-45 transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Re-compress</span>
                </button>
                {files.length === 1 ? (
                  <>
                    {!files[0].info.isEncrypted &&
                      findAnalysis(files[0].path) &&
                      !findAnalysis(files[0].path)?.alreadyOptimal && (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => setConfirmReplaceOpen(true)}
                          className="px-3.5 py-2.5 rounded-xl text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-200 disabled:opacity-45 transition-colors"
                        >
                          Replace Original
                        </button>
                      )}
                    <button
                      type="button"
                      disabled={saving || !findAnalysis(files[0].path)}
                      onClick={() => handleSaveSingleCopy(files[0])}
                      className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 disabled:opacity-45 text-white shadow-xs transition-colors"
                    >
                      <Save className="w-4 h-4" />
                      <span>
                        {saving ? 'Saving...' : 'Save Compressed Copy...'}
                      </span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={saving || Object.keys(analyses).length === 0}
                    onClick={handleSaveBatchToFolder}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 disabled:opacity-45 text-white shadow-xs transition-colors"
                  >
                    <FolderOutput className="w-4 h-4" />
                    <span>
                      {saving
                        ? 'Saving Batch...'
                        : `Save All (${Object.keys(analyses).length}) Copies to Folder...`}
                    </span>
                  </button>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {compareFile && compareAnalysis && (
        <SideBySideCompareModal
          file={compareFile}
          analysis={compareAnalysis}
          onClose={() => setCompareTargetPath(null)}
        />
      )}

      {confirmReplaceOpen && files.length === 1 && (
        <ReplaceOriginalConfirmModal
          fileName={files[0].info.fileName}
          onCancel={() => setConfirmReplaceOpen(false)}
          onConfirm={executeReplaceOriginalSingle}
        />
      )}

      <ToastBanner message={notice} onDismiss={dismissNotice} />
    </div>
  );
}
