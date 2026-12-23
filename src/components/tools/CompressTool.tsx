import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Columns2,
  ChevronLeft,
  ChevronRight,
  FileDown,
  FilePlus2,
  FolderOutput,
  Loader2,
  Save,
  Scissors,
  Sparkles,
  Trash2,
  X,
  ZoomIn,
} from 'lucide-react';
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
import { formatFileSize } from '../browser/QuickPreviewPane';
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
  const [pageIdx, setPageIdx] = useState(0);
  const [zoomPx, setZoomPx] = useState<850 | 1250 | 1750>(1250);
  const [origUrl, setOrigUrl] = useState<string | null>(null);
  const [compUrl, setCompUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let oCreated: string | null = null;
    let cCreated: string | null = null;
    setLoading(true);

    Promise.all([
      renderPdfPageBlobUrl(file.path, pageIdx, zoomPx, file.password),
      renderCompressedPreviewBlobUrl(analysis.previewId, pageIdx, zoomPx),
    ])
      .then(([oUrl, cUrl]) => {
        if (cancelled) {
          URL.revokeObjectURL(oUrl);
          URL.revokeObjectURL(cUrl);
          return;
        }
        oCreated = oUrl;
        cCreated = cUrl;
        setOrigUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return oUrl;
        });
        setCompUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return cUrl;
        });
        setLoading(false);
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      if (oCreated && oCreated !== origUrl) URL.revokeObjectURL(oCreated);
      if (cCreated && cCreated !== compUrl) URL.revokeObjectURL(cCreated);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.path, file.password, analysis.previewId, pageIdx, zoomPx]);

  useEffect(() => {
    return () => {
      setOrigUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      setCompUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
    };
  }, []);

  return (
    <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px] flex items-center justify-center p-5">
      <div className="w-full max-w-6xl h-[86vh] rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl flex flex-col overflow-hidden">
        {/* Top bar */}
        <div className="h-13 px-5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-4 shrink-0">
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-slate-900 dark:text-zinc-100 truncate">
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
            {/* Page stepper */}
            {analysis.pageCount > 1 && (
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-zinc-800 text-xs">
                <button
                  type="button"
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

            {/* Detail Zoom Selector */}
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
              className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-zinc-800"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Side-by-side comparison panes */}
        <div className="flex-1 grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-slate-200 dark:divide-zinc-800 overflow-hidden bg-slate-100 dark:bg-zinc-950">
          <div className="flex flex-col overflow-hidden">
            <div className="px-4 py-2 bg-white/80 dark:bg-zinc-900/80 border-b border-slate-200 dark:border-zinc-800 text-xs font-semibold flex items-center justify-between">
              <span>Before (Original)</span>
              <span className="text-slate-500">
                {formatFileSize(analysis.originalBytes)}
              </span>
            </div>
            <div className="flex-1 overflow-auto p-4 flex items-start justify-center">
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
            <div className="flex-1 overflow-auto p-4 flex items-start justify-center">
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
      </div>
    </div>
  );
}

export function CompressTool() {
  const queuedToolPaths = useAppStore((s) => s.queuedToolPaths);
  const queuedToolPassword = useAppStore((s) => s.queuedToolPassword);
  const navigate = useAppStore((s) => s.navigate);
  const openTool = useAppStore((s) => s.openTool);

  const [files, setFiles] = useState<QueuedCompressFile[]>([]);
  const [presetTab, setPresetTab] = useState<PresetTab>('balanced');
  const [targetMb, setTargetMb] = useState<number>(2.0);

  const [analyses, setAnalyses] = useState<
    Record<string, CompressionAnalysisItem>
  >({});
  const [analyzing, setAnalyzing] = useState(false);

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
  const [notice, setNotice] = useState<string | null>(null);

  const loadedPathsRef = useRef<Set<string>>(new Set());
  const runIdRef = useRef(0);
  const analyzingRef = useRef(false);
  const cancelGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showNotice = (msg: string) => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
    }
    setNotice(msg);
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null;
      setNotice(null);
    }, 4000);
  };

  const dismissNotice = () => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setNotice(null);
  };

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
      void cancelCompressAnalysis();
    }
    if (clearResults) {
      setAnalyses({});
      setCompareTargetPath(null);
    }
  };

  // Immediately abort any running backend compression job when leaving this tool
  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      analyzingRef.current = false;
      if (cancelGuardTimerRef.current !== null) {
        clearTimeout(cancelGuardTimerRef.current);
        cancelGuardTimerRef.current = null;
      }
      if (noticeTimerRef.current !== null) {
        clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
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
      const info = await getPdfDocumentInfo(p, pwd, false);
      added.push({
        path: p,
        info,
        password: info.needsPassword ? undefined : pwd,
      });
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
      void appendPaths(queuedToolPaths, queuedToolPassword);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedToolPaths]);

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

  const handleChangeTargetMb = (nextMb: number) => {
    cancelActiveCompression(true);
    setSaveError(null);
    setSingleOutcome(null);
    setBatchSummary(null);
    setTargetMb(nextMb);
  };

  const handleStartCompress = () => {
    if (unlockedFiles.length === 0 || saving) return;
    const myRunId = runIdRef.current + 1;
    runIdRef.current = myRunId;
    analyzingRef.current = true;

    // Brief guard so accidental double/rapid clicks on Compress don't immediately trigger Cancel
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

    analyzeCompressBatch(
      unlockedFiles.map((f) => ({
        path: f.path,
        password: f.password ?? null,
      })),
      activeMode
    )
      .then((items) => {
        if (runIdRef.current !== myRunId) return;
        const nextMap: Record<string, CompressionAnalysisItem> = {};
        items.forEach((it) => {
          nextMap[it.sourcePath.toLowerCase()] = it;
        });
        analyzingRef.current = false;
        clearCancelGuard();
        setAnalyses(nextMap);
        setAnalyzing(false);
      })
      .catch((err) => {
        if (runIdRef.current !== myRunId) return;
        analyzingRef.current = false;
        clearCancelGuard();
        setAnalyzing(false);
        const normalized = normalizeSaveError(err);
        if (normalized.code === 'CANCELLED') return;
        setSaveError(normalized);
      });
  };

  const findAnalysis = (filePath: string): CompressionAnalysisItem | undefined =>
    analyses[filePath.toLowerCase()];

  const handlePickMore = async () => {
    const picked = await pickPdfFiles(true);
    if (picked.length > 0) {
      await appendPaths(picked);
    }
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
      // Refresh local metadata after replacing original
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

        <button
          type="button"
          onClick={handlePickMore}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 hover:border-emerald-500/60 text-slate-800 dark:text-zinc-100 transition-colors"
        >
          <FilePlus2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          <span>Add PDFs</span>
        </button>
      </div>

      <SaveSuccessBanner
        outcome={singleOutcome}
        multiSummary={batchSummary}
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

      {/* Portal Target MB Selector Bar */}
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
                onClick={() => handleChangeTargetMb(mb)}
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
                step="0.25"
                min="0.25"
                max="200"
                value={targetMb}
                onChange={(e) => handleChangeTargetMb(Number(e.target.value))}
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
          onClick={handlePickMore}
          className="p-14 rounded-2xl border-2 border-dashed border-slate-300 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/40 hover:border-emerald-500/60 text-center cursor-pointer transition-colors"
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

                      {analyzing && (
                        <span className="px-2 py-0.5 rounded-full text-[11px] bg-slate-100 dark:bg-zinc-800 text-slate-500">
                          Optimizing...
                        </span>
                      )}

                      {!analyzing && analysis && (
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

                    {/* Helpful 1-click Split fallback if a dense multi-page scan cannot fit under target MB */}
                    {!analyzing &&
                      analysis &&
                      analysis.targetCeilingBytes !== null &&
                      !analysis.reachedTarget &&
                      analysis.pageCount > 1 && (
                        <button
                          type="button"
                          onClick={() => openTool('split', [f.path])}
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

                  {/* Per-file Compare + Save / Remove Controls */}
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

          {/* Summary & Action Footer (pinned at bottom of viewport while scrolling) */}
          <div className="sticky bottom-4 z-20 mt-6 p-4 rounded-xl bg-white/95 dark:bg-zinc-900/95 backdrop-blur-sm border border-slate-200 dark:border-zinc-800 shadow-lg flex flex-wrap items-center justify-between gap-4">
            <div className="text-xs">
              {analyzing ? (
                <span className="inline-flex items-center gap-2 text-slate-600 dark:text-zinc-300 font-medium">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600 dark:text-emerald-400" />
                  <span>
                    Compressing {unlockedFiles.length}{' '}
                    {unlockedFiles.length === 1 ? 'file' : 'files'} (
                    {activeModeLabel})...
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
                onClick={handleStartCompress}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 text-white shadow-xs transition-colors"
              >
                <FileDown className="w-4 h-4" />
                <span>
                  {unlockedFiles.length > 1
                    ? `Compress ${unlockedFiles.length} PDFs`
                    : 'Compress PDF'}
                </span>
              </button>
            ) : files.length === 1 ? (
              <div className="flex items-center gap-2.5">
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
              </div>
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

      {notice && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-24 left-1/2 -translate-x-1/2 z-40 flex items-center gap-3 px-4 py-2.5 rounded-xl bg-slate-900 dark:bg-zinc-800 text-white text-xs font-medium shadow-lg border border-slate-700/60 dark:border-zinc-700"
        >
          <span>{notice}</span>
          <button
            type="button"
            onClick={dismissNotice}
            aria-label="Dismiss notification"
            className="p-0.5 rounded text-slate-400 hover:text-white transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
