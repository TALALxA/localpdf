import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Check, FilePlus2, FolderOutput, Scissors } from 'lucide-react';
import {
  getPdfDocumentInfo,
  normalizeSaveError,
  pickFolder,
  pickPdfFiles,
  pickSavePdfDestination,
  splitPdf,
  suggestOutputCopyPath,
} from '../../lib/ipc';
import type {
  PdfDocumentInfo,
  SafeSaveError,
  SafeSaveOutcome,
  SplitModeSpec,
} from '../../lib/types';
import { useAppStore } from '../../stores/appStore';
import {
  InlinePasswordCard,
  LazyPageThumbnail,
  SaveErrorBanner,
  SaveSuccessBanner,
  parsePageRangesClient,
} from './ToolCommon';

type UiSplitTab = 'customRanges' | 'fixedInterval' | 'burstPages';

const PART_COLORS = [
  'bg-rose-600 text-white',
  'bg-sky-600 text-white',
  'bg-emerald-600 text-white',
  'bg-amber-600 text-white',
  'bg-violet-600 text-white',
];

export function SplitTool() {
  const queuedToolPaths = useAppStore((s) => s.queuedToolPaths);
  const queuedToolPassword = useAppStore((s) => s.queuedToolPassword);
  const queuedToolSeq = useAppStore((s) => s.queuedToolSeq);
  const clearQueuedToolPaths = useAppStore((s) => s.clearQueuedToolPaths);
  const navigate = useAppStore((s) => s.navigate);
  const loadSeqRef = useRef(0);

  const [docInfo, setDocInfo] = useState<PdfDocumentInfo | null>(null);
  const [password, setPassword] = useState<string | undefined>(undefined);

  const [tab, setTab] = useState<UiSplitTab>('customRanges');
  const [rangeExpr, setRangeExpr] = useState('1');
  const [mergeRangesIntoOne, setMergeRangesIntoOne] = useState(false);
  const [intervalN, setIntervalN] = useState(2);
  const [intervalInput, setIntervalInput] = useState('2');
  const [burstMode, setBurstMode] = useState<'all' | 'selected'>('all');
  const [selectedPages1Based, setSelectedPages1Based] = useState<Set<number>>(
    new Set()
  );
  const [lastClickedPage1, setLastClickedPage1] = useState<number | null>(null);
  const [createSubfolder, setCreateSubfolder] = useState(true);

  const [saving, setSaving] = useState(false);
  const [singleOutcome, setSingleOutcome] = useState<SafeSaveOutcome | null>(
    null
  );
  const [multiSummary, setMultiSummary] = useState<{
    outputDir: string;
    count: number;
  } | null>(null);
  const [saveError, setSaveError] = useState<SafeSaveError | null>(null);

  const loadPdf = async (path: string, pwd?: string) => {
    const seq = ++loadSeqRef.current;
    setSingleOutcome(null);
    setMultiSummary(null);
    setSaveError(null);
    try {
      const info = await getPdfDocumentInfo(path, pwd, false);
      if (seq !== loadSeqRef.current) return;
      setDocInfo(info);
      setPassword(info.needsPassword ? undefined : pwd);
      setSelectedPages1Based(new Set());
      setLastClickedPage1(null);

      if (info.errorMessage && !info.needsPassword) {
        setSaveError(normalizeSaveError(info.errorMessage));
      }

      if (!info.needsPassword && !info.errorMessage && info.pages.length > 1) {
        const mid = Math.max(1, Math.floor(info.pages.length / 2));
        setRangeExpr(`1-${mid}, ${mid + 1}-${info.pages.length}`);
      } else {
        setRangeExpr('1');
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setSaveError(normalizeSaveError(err));
    }
  };

  useEffect(() => {
    if (queuedToolPaths[0]) {
      const target = queuedToolPaths[0];
      const pwd = queuedToolPassword;
      clearQueuedToolPaths();
      void loadPdf(target, pwd);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedToolSeq]);

  const handlePickPdf = async () => {
    const picked = await pickPdfFiles(false);
    if (picked[0]) {
      await loadPdf(picked[0]);
    }
  };

  const totalPages = docInfo?.pages.length ?? 0;

  const applyRangePreset = (preset: 'half' | 'odd' | 'even') => {
    if (totalPages <= 1) return;
    if (preset === 'half') {
      const mid = Math.max(1, Math.floor(totalPages / 2));
      setRangeExpr(`1-${mid}, ${mid + 1}-${totalPages}`);
      setMergeRangesIntoOne(false);
    } else if (preset === 'odd') {
      const odds: number[] = [];
      for (let p = 1; p <= totalPages; p += 2) odds.push(p);
      setRangeExpr(odds.join(', '));
      setMergeRangesIntoOne(true);
    } else {
      const evens: number[] = [];
      for (let p = 2; p <= totalPages; p += 2) evens.push(p);
      setRangeExpr(evens.join(', '));
      setMergeRangesIntoOne(true);
    }
  };

  const splitPlan = useMemo((): {
    valid: boolean;
    error: string | null;
    fileCount: number;
    pagePartMap: Map<number, number[]>;
    spec: SplitModeSpec | null;
  } => {
    const emptyMap = new Map<number, number[]>();
    if (!docInfo || docInfo.needsPassword || totalPages === 0) {
      return {
        valid: false,
        error: null,
        fileCount: 0,
        pagePartMap: emptyMap,
        spec: null,
      };
    }
    if (totalPages <= 1) {
      return {
        valid: false,
        error: 'This PDF only has 1 page and cannot be split.',
        fileCount: 0,
        pagePartMap: emptyMap,
        spec: null,
      };
    }

    const addPart = (p0: number, partNum: number) => {
      const arr = emptyMap.get(p0) ?? [];
      if (!arr.includes(partNum)) arr.push(partNum);
      emptyMap.set(p0, arr);
    };

    if (tab === 'customRanges') {
      const parsed = parsePageRangesClient(rangeExpr, totalPages);
      if (!parsed.ok) {
        return {
          valid: false,
          error: parsed.error,
          fileCount: 0,
          pagePartMap: emptyMap,
          spec: null,
        };
      }
      if (mergeRangesIntoOne) {
        parsed.pages0.forEach((p0) => addPart(p0, 1));
      } else {
        parsed.ranges.forEach(([s, e], idx) => {
          for (let p = s; p <= e; p++) addPart(p - 1, idx + 1);
        });
      }
      return {
        valid: true,
        error: null,
        fileCount: mergeRangesIntoOne ? 1 : parsed.ranges.length,
        pagePartMap: emptyMap,
        spec: {
          mode: 'customRanges',
          rangeExpr,
          mergeIntoSinglePdf: mergeRangesIntoOne,
        },
      };
    }

    if (tab === 'fixedInterval') {
      if (!Number.isInteger(intervalN) || intervalN < 1) {
        return {
          valid: false,
          error: 'Interval must be at least 1 page.',
          fileCount: 0,
          pagePartMap: emptyMap,
          spec: null,
        };
      }
      let part = 1;
      for (let start = 0; start < totalPages; start += intervalN) {
        const end = Math.min(totalPages, start + intervalN);
        for (let p0 = start; p0 < end; p0++) addPart(p0, part);
        part++;
      }
      return {
        valid: true,
        error: null,
        fileCount: part - 1,
        pagePartMap: emptyMap,
        spec: {
          mode: 'fixedInterval',
          everyNPages: intervalN,
        },
      };
    }

    if (burstMode === 'all') {
      for (let p0 = 0; p0 < totalPages; p0++) addPart(p0, p0 + 1);
      return {
        valid: true,
        error: null,
        fileCount: totalPages,
        pagePartMap: emptyMap,
        spec: {
          mode: 'burstPages',
          selectedPages: [],
        },
      };
    }

    const sortedSelected = Array.from(selectedPages1Based).sort((a, b) => a - b);
    if (sortedSelected.length === 0) {
      return {
        valid: false,
        error: 'Click one or more pages on the right to extract.',
        fileCount: 0,
        pagePartMap: emptyMap,
        spec: null,
      };
    }
    sortedSelected.forEach((p1, idx) => addPart(p1 - 1, idx + 1));
    return {
      valid: true,
      error: null,
      fileCount: sortedSelected.length,
      pagePartMap: emptyMap,
      spec: {
        mode: 'burstPages',
        selectedPages: sortedSelected,
      },
    };
  }, [
    docInfo,
    totalPages,
    tab,
    rangeExpr,
    mergeRangesIntoOne,
    intervalN,
    burstMode,
    selectedPages1Based,
  ]);

  useEffect(() => {
    setCreateSubfolder(splitPlan.fileCount > 3);
  }, [splitPlan.fileCount]);

  const handleToggleBurstPage = (e: React.MouseEvent, p1: number) => {
    if (e.shiftKey && lastClickedPage1 !== null) {
      const start = Math.min(lastClickedPage1, p1);
      const end = Math.max(lastClickedPage1, p1);
      setSelectedPages1Based((prev) => {
        const next = new Set(prev);
        for (let p = start; p <= end; p++) next.add(p);
        return next;
      });
      setLastClickedPage1(p1);
      return;
    }

    setSelectedPages1Based((prev) => {
      const next = new Set(prev);
      if (next.has(p1)) next.delete(p1);
      else next.add(p1);
      return next;
    });
    setLastClickedPage1(p1);
  };

  const handleExecuteSplit = async () => {
    if (!docInfo || !splitPlan.valid || !splitPlan.spec) return;
    setSaveError(null);
    setSingleOutcome(null);
    setMultiSummary(null);

    let singleOutputFile: string | undefined;
    let outputDir: string | undefined;

    if (splitPlan.fileCount === 1) {
      const suggested = await suggestOutputCopyPath(docInfo.path, '_extracted');
      const picked = await pickSavePdfDestination(
        suggested,
        'Save Extracted PDF'
      );
      if (!picked) return;
      singleOutputFile = picked;
    } else {
      const dir = await pickFolder('Choose Destination Folder for Split PDFs');
      if (!dir) return;
      outputDir = dir;
    }

    setSaving(true);
    try {
      const res = await splitPdf({
        source: {
          sourceId: 'split_src',
          path: docInfo.path,
          password: password ?? null,
        },
        splitSpec: splitPlan.spec,
        singleOutputFile,
        outputDir,
        createSubfolder: splitPlan.fileCount > 1 && createSubfolder,
      });

      if (res.files.length === 1) {
        setSingleOutcome(res.files[0]);
      } else {
        setMultiSummary({
          outputDir: res.outputDir,
          count: res.files.length,
        });
      }
    } catch (err) {
      setSaveError(normalizeSaveError(err));
    } finally {
      setSaving(false);
    }
  };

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
            <Scissors className="w-5 h-5 text-orange-600 dark:text-orange-400" />
            <span>Split PDF</span>
          </h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            Extract specific page ranges or split a document into separate files.
          </p>
        </div>

        <button
          type="button"
          onClick={handlePickPdf}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 hover:border-orange-500/60 text-slate-800 dark:text-zinc-100 transition-colors"
        >
          <FilePlus2 className="w-4 h-4 text-orange-600 dark:text-orange-400" />
          <span>{docInfo ? 'Switch PDF...' : 'Select PDF...'}</span>
        </button>
      </div>

      <SaveSuccessBanner
        outcome={singleOutcome}
        multiSummary={multiSummary}
        currentTool="split"
        onDismiss={() => {
          setSingleOutcome(null);
          setMultiSummary(null);
        }}
      />
      <SaveErrorBanner
        error={saveError}
        onDismiss={() => setSaveError(null)}
      />

      {!docInfo ? (
        <div
          role="button"
          tabIndex={0}
          onClick={handlePickPdf}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              void handlePickPdf();
            }
          }}
          className="p-14 rounded-2xl border-2 border-dashed border-slate-300 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/40 hover:border-orange-500/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/60 text-center cursor-pointer transition-colors"
        >
          <Scissors className="w-9 h-9 text-orange-500 mx-auto mb-3" />
          <p className="text-sm font-semibold text-slate-800 dark:text-zinc-200">
            Select or drop a PDF to split
          </p>
        </div>
      ) : docInfo.needsPassword ? (
        <InlinePasswordCard
          fileName={docInfo.fileName}
          errorMessage={docInfo.errorMessage}
          onUnlock={(pwd) => loadPdf(docInfo.path, pwd)}
        />
      ) : (
        <>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
            {/* Left Configuration Card */}
            <div className="lg:sticky lg:top-6 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 space-y-4">
              <div>
                <p className="text-xs font-semibold text-slate-900 dark:text-zinc-100 truncate">
                  {docInfo.fileName}
                </p>
                <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                  {totalPages} page{totalPages === 1 ? '' : 's'}
                </p>
              </div>

              {/* Split Mode Tabs */}
              <div className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-slate-100 dark:bg-zinc-950 text-xs">
                {(
                  [
                    ['customRanges', 'Ranges'],
                    ['fixedInterval', 'Every N Pages'],
                    ['burstPages', 'Separate Pages'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setTab(id)}
                    className={`py-1.5 rounded-md font-medium transition-colors ${
                      tab === id
                        ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-2xs'
                        : 'text-slate-500 dark:text-zinc-400'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {tab === 'customRanges' && (
                <div className="space-y-3 text-xs">
                  <div>
                    <label className="block font-medium text-slate-700 dark:text-zinc-300 mb-1">
                      Page Ranges (1–{totalPages})
                    </label>
                    <input
                      type="text"
                      value={rangeExpr}
                      onChange={(e) => setRangeExpr(e.target.value)}
                      placeholder="e.g. 1-3, 5, 8-12"
                      className="w-full px-3 py-2 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 focus:outline-none focus:border-rose-500"
                    />
                  </div>
                  {totalPages > 1 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => applyRangePreset('half')}
                        className="px-2 py-1 rounded-md text-[11px] font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-orange-500/15 hover:text-orange-700 dark:hover:text-orange-300 text-slate-600 dark:text-zinc-300"
                      >
                        Split in half
                      </button>
                      <button
                        type="button"
                        onClick={() => applyRangePreset('odd')}
                        className="px-2 py-1 rounded-md text-[11px] font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-orange-500/15 hover:text-orange-700 dark:hover:text-orange-300 text-slate-600 dark:text-zinc-300"
                      >
                        Odd pages
                      </button>
                      <button
                        type="button"
                        onClick={() => applyRangePreset('even')}
                        className="px-2 py-1 rounded-md text-[11px] font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-orange-500/15 hover:text-orange-700 dark:hover:text-orange-300 text-slate-600 dark:text-zinc-300"
                      >
                        Even pages
                      </button>
                    </div>
                  )}
                  <label className="flex items-center gap-2 text-slate-600 dark:text-zinc-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={mergeRangesIntoOne}
                      onChange={(e) => setMergeRangesIntoOne(e.target.checked)}
                      className="rounded accent-rose-600"
                    />
                    <span>Merge all selected ranges into 1 PDF file</span>
                  </label>
                </div>
              )}

              {tab === 'fixedInterval' && (
                <div className="space-y-2 text-xs">
                  <label className="block font-medium text-slate-700 dark:text-zinc-300">
                    Split every N pages
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={Math.max(1, totalPages)}
                    value={intervalInput}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setIntervalInput(raw);
                      const parsed = parseInt(raw, 10);
                      if (Number.isInteger(parsed) && parsed >= 1) {
                        setIntervalN(Math.min(Math.max(1, totalPages), parsed));
                      }
                    }}
                    onBlur={() => {
                      const parsed = parseInt(intervalInput, 10);
                      const clamped =
                        Number.isInteger(parsed) && parsed >= 1
                          ? Math.min(Math.max(1, totalPages), parsed)
                          : intervalN;
                      setIntervalN(clamped);
                      setIntervalInput(String(clamped));
                    }}
                    className="w-full px-3 py-2 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 focus:outline-none focus:border-rose-500"
                  />
                </div>
              )}

              {tab === 'burstPages' && (
                <div className="space-y-2.5 text-xs">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      checked={burstMode === 'all'}
                      onChange={() => setBurstMode('all')}
                      className="accent-rose-600"
                    />
                    <span>Extract every page into separate 1-page PDFs</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      checked={burstMode === 'selected'}
                      onChange={() => setBurstMode('selected')}
                      className="accent-rose-600"
                    />
                    <span>Select individual pages on the right (Shift+Click for ranges)</span>
                  </label>

                  {burstMode === 'selected' && totalPages > 0 && (
                    <div className="pt-1 flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedPages1Based(
                            new Set(
                              Array.from({ length: totalPages }, (_, i) => i + 1)
                            )
                          )
                        }
                        className="px-2 py-1 rounded-md text-[11px] font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-200"
                      >
                        Select All
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedPages1Based((prev) => {
                            const next = new Set<number>();
                            for (let p = 1; p <= totalPages; p++) {
                              if (!prev.has(p)) next.add(p);
                            }
                            return next;
                          })
                        }
                        className="px-2 py-1 rounded-md text-[11px] font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-200"
                      >
                        Invert
                      </button>
                      <button
                        type="button"
                        disabled={selectedPages1Based.size === 0}
                        onClick={() => {
                          setSelectedPages1Based(new Set());
                          setLastClickedPage1(null);
                        }}
                        className="px-2 py-1 rounded-md text-[11px] font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-200 disabled:opacity-40"
                      >
                        Clear
                      </button>
                    </div>
                  )}
                </div>
              )}

              {splitPlan.fileCount > 1 && (
                <label className="pt-2 border-t border-slate-200 dark:border-zinc-800 flex items-start gap-2 text-xs text-slate-600 dark:text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={createSubfolder}
                    onChange={(e) => setCreateSubfolder(e.target.checked)}
                    className="mt-0.5 rounded accent-rose-600"
                  />
                  <span>
                    Place files in a dedicated{' '}
                    <code className="text-[11px] px-1 rounded bg-slate-100 dark:bg-zinc-800">
                      {docInfo.fileName.replace(/\.pdf$/i, '')}_split
                    </code>{' '}
                    subfolder
                  </span>
                </label>
              )}

              {splitPlan.error && (
                <p className="text-xs text-rose-600 dark:text-rose-400">
                  {splitPlan.error}
                </p>
              )}

              <button
                type="button"
                disabled={!splitPlan.valid || saving}
                onClick={handleExecuteSplit}
                className="w-full inline-flex items-center justify-center gap-2 py-2.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 disabled:opacity-45 text-white shadow-xs transition-colors"
              >
                <FolderOutput className="w-4 h-4" />
                <span>
                  {saving
                    ? 'Splitting...'
                    : splitPlan.fileCount <= 1
                      ? 'Extract & Save PDF...'
                      : `Split into ${splitPlan.fileCount} PDFs...`}
                </span>
              </button>
            </div>

            {/* Right Live Page Slice Preview Grid */}
            <div className="lg:col-span-2 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
              {docInfo.pages.map((p) => {
                const p1 = p.pageIndex + 1;
                const parts = splitPlan.pagePartMap.get(p.pageIndex) ?? [];
                const included = parts.length > 0;
                const clickable =
                  tab === 'burstPages' && burstMode === 'selected';
                const isSelectedTile = selectedPages1Based.has(p1);

                return (
                  <div
                    key={p.pageIndex}
                    role={clickable ? 'checkbox' : undefined}
                    aria-checked={clickable ? isSelectedTile : undefined}
                    tabIndex={clickable ? 0 : undefined}
                    onClick={(e) => {
                      if (!clickable) return;
                      handleToggleBurstPage(e, p1);
                    }}
                    onKeyDown={(e) => {
                      if (!clickable) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedPages1Based((prev) => {
                          const next = new Set(prev);
                          if (next.has(p1)) next.delete(p1);
                          else next.add(p1);
                          return next;
                        });
                      }
                    }}
                    className={`p-2.5 rounded-xl border transition-all select-none ${
                      clickable
                        ? 'cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/60'
                        : ''
                    } ${
                      included
                        ? 'bg-white dark:bg-zinc-900 border-orange-500/60 shadow-2xs'
                        : 'bg-slate-100/60 dark:bg-zinc-900/40 border-slate-200 dark:border-zinc-800 opacity-55'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1 mb-1.5">
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 dark:text-zinc-300 tabular-nums">
                        {clickable && (
                          <span
                            aria-hidden="true"
                            className={`w-4 h-4 rounded flex items-center justify-center border transition-colors ${
                              isSelectedTile
                                ? 'bg-orange-500 border-orange-500 text-white'
                                : 'bg-white dark:bg-zinc-900 border-slate-300 dark:border-zinc-600'
                            }`}
                          >
                            {isSelectedTile && (
                              <Check className="w-2.5 h-2.5 stroke-[3]" />
                            )}
                          </span>
                        )}
                        Page {p1}
                      </span>
                      {parts.length > 0 && (
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                            PART_COLORS[(parts[0] - 1) % PART_COLORS.length]
                          }`}
                        >
                          {parts.length === 1
                            ? `File ${parts[0]}`
                            : `${parts.length} files`}
                        </span>
                      )}
                    </div>
                    <LazyPageThumbnail
                      docPath={docInfo.path}
                      password={password}
                      pageIndex={p.pageIndex}
                    />
                  </div>
                );
              })}
            </div>
          </div>

          {/* Sticky bottom action bar on narrower windows */}
          <div className="lg:hidden sticky bottom-4 z-20 mt-6 p-4 rounded-xl bg-white/95 dark:bg-zinc-900/95 backdrop-blur-sm border border-slate-200 dark:border-zinc-800 shadow-lg flex items-center justify-between gap-3">
            <div className="text-xs text-slate-600 dark:text-zinc-300 truncate">
              <span className="font-semibold text-slate-900 dark:text-zinc-100">
                {docInfo.fileName}
              </span>{' '}
              • {totalPages} page{totalPages === 1 ? '' : 's'}
            </div>
            <button
              type="button"
              disabled={!splitPlan.valid || saving}
              onClick={handleExecuteSplit}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 disabled:opacity-45 text-white shadow-xs transition-colors shrink-0"
            >
              <FolderOutput className="w-4 h-4" />
              <span>
                {saving
                  ? 'Splitting...'
                  : splitPlan.fileCount <= 1
                    ? 'Extract & Save PDF...'
                    : `Split into ${splitPlan.fileCount} PDFs...`}
              </span>
            </button>
          </div>
        </>
      )}
    </div>
  );
}
