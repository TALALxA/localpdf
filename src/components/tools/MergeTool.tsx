import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  ArrowDownAZ,
  ArrowLeft,
  ArrowUpDown,
  Combine,
  FilePlus2,
  GripVertical,
  LayoutGrid,
  List,
  RotateCcw,
  RotateCw,
  Save,
  Trash2,
} from 'lucide-react';
import { formatFileSize } from '../../lib/format';
import {
  assemblePdf,
  getPdfDocumentInfo,
  normalizeSaveError,
  pickPdfFiles,
  pickSavePdfDestination,
  suggestOutputCopyPath,
} from '../../lib/ipc';
import type {
  PageRecipeItem,
  PdfDocumentInfo,
  SafeSaveError,
  SafeSaveOutcome,
} from '../../lib/types';
import { useAppStore } from '../../stores/appStore';
import { ConfirmModal } from '../common/Modal';
import { ToastBanner, useToast } from '../common/ToastBanner';
import {
  InlinePasswordCard,
  LazyPageThumbnail,
  SaveErrorBanner,
  SaveSuccessBanner,
  parsePageRangesClient,
} from './ToolCommon';

interface MergeSourceDoc {
  sourceId: string;
  path: string;
  password?: string;
  info: PdfDocumentInfo;
  rangeFilter: string;
  badgeColor: string;
}

interface MixedPageCard {
  id: string;
  sourceId: string;
  fileName: string;
  badgeColor: string;
  docPath: string;
  password?: string;
  pageIndex: number;
  extraRotationDegrees: number;
}

const BADGE_PALETTE = [
  'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30',
  'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30',
  'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
  'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
  'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30',
];

function SortableFileRow({
  doc,
  onChangeRange,
  onRemove,
  onUnlock,
}: {
  doc: MergeSourceDoc;
  onChangeRange: (val: string) => void;
  onRemove: () => void;
  onUnlock: (pwd: string) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition } =
    useSortable({ id: doc.sourceId });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  if (doc.info.needsPassword) {
    return (
      <div ref={setNodeRef} style={style}>
        <InlinePasswordCard
          fileName={doc.info.fileName}
          errorMessage={doc.info.errorMessage}
          onUnlock={onUnlock}
          onRemove={onRemove}
        />
      </div>
    );
  }

  const totalPages = doc.info.pages.length;
  const rangeCheck = doc.rangeFilter.trim()
    ? parsePageRangesClient(doc.rangeFilter, totalPages)
    : null;

  return (
    <div
      ref={setNodeRef}
      style={style}
      className="p-3.5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 flex items-center gap-3.5 shadow-2xs"
    >
      <button
        type="button"
        {...attributes}
        {...listeners}
        aria-label={`Reorder ${doc.info.fileName}`}
        className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-grab active:cursor-grabbing shrink-0 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/60"
        title="Drag to reorder file (or press Space + Arrows)"
      >
        <GripVertical className="w-4 h-4" />
      </button>

      <div className="w-12 shrink-0">
        {totalPages > 0 && (
          <LazyPageThumbnail
            docPath={doc.path}
            password={doc.password}
            pageIndex={0}
          />
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span
            className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border shrink-0 ${doc.badgeColor}`}
          >
            {totalPages}p
          </span>
          <p className="text-xs font-semibold text-slate-900 dark:text-zinc-100 truncate">
            {doc.info.fileName}
          </p>
        </div>
        <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
          {formatFileSize(doc.info.fileSizeBytes)} • {doc.path}
        </p>
        {rangeCheck && !rangeCheck.ok && (
          <p className="text-[11px] text-rose-600 dark:text-rose-400 mt-1">
            {rangeCheck.error}
          </p>
        )}
      </div>

      <div className="w-36 shrink-0">
        <label className="block text-[10px] text-slate-500 dark:text-zinc-400 mb-0.5">
          Pages (optional)
        </label>
        <input
          type="text"
          aria-label={`Page range for ${doc.info.fileName}`}
          value={doc.rangeFilter}
          onChange={(e) => onChangeRange(e.target.value)}
          placeholder={`All (1-${Math.max(1, totalPages)})`}
          className="w-full px-2.5 py-1 rounded-lg text-xs bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 focus:outline-none focus:border-rose-500"
        />
      </div>

      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove ${doc.info.fileName}`}
        title="Remove from merge list"
        className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-500/10 shrink-0"
      >
        <Trash2 className="w-4 h-4" />
      </button>
    </div>
  );
}

function SortableMixedPageTile({
  item,
  index,
  onRotate,
  onDelete,
  canDelete,
}: {
  item: MixedPageCard;
  index: number;
  onRotate: (delta: number) => void;
  onDelete: () => void;
  canDelete: boolean;
}) {
  const { attributes, listeners, setNodeRef, transform, transition } =
    useSortable({ id: item.id });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const rotLabel = ((item.extraRotationDegrees % 360) + 360) % 360;

  return (
    <div
      ref={setNodeRef}
      style={style}
      className="group p-2.5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 hover:border-rose-500/50 flex flex-col shadow-2xs"
    >
      <div className="flex items-center justify-between gap-1 mb-1.5">
        <button
          type="button"
          {...attributes}
          {...listeners}
          aria-label={`Reorder output page ${index + 1}`}
          className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-600 dark:text-zinc-300 cursor-grab active:cursor-grabbing rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/60"
          title="Drag to reorder page (or press Space + Arrows)"
        >
          <GripVertical className="w-3.5 h-3.5 text-slate-400" />
          #{index + 1}
        </button>

        <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
          <button
            type="button"
            onClick={() => onRotate(-90)}
            aria-label={`Rotate page ${index + 1} left`}
            title="Rotate 90° left"
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-500"
          >
            <RotateCcw className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={() => onRotate(90)}
            aria-label={`Rotate page ${index + 1} right`}
            title="Rotate 90° right"
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-500"
          >
            <RotateCw className="w-3 h-3" />
          </button>
          <button
            type="button"
            disabled={!canDelete}
            onClick={onDelete}
            aria-label={`Remove page ${index + 1}`}
            title="Remove page"
            className="p-1 rounded hover:bg-rose-500/15 text-slate-500 hover:text-rose-600 disabled:opacity-30"
          >
            <Trash2 className="w-3 h-3" />
          </button>
        </div>
      </div>

      <div
        {...attributes}
        {...listeners}
        className="cursor-grab active:cursor-grabbing relative"
      >
        <LazyPageThumbnail
          docPath={item.docPath}
          password={item.password}
          pageIndex={item.pageIndex}
          extraRotationDegrees={item.extraRotationDegrees}
        />
        {rotLabel !== 0 && (
          <span className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded bg-slate-900/80 text-white text-[10px] font-medium">
            +{rotLabel}°
          </span>
        )}
      </div>

      <div className="mt-2 flex items-center justify-between gap-1">
        <span
          className={`px-1.5 py-0.5 rounded text-[10px] font-medium border truncate max-w-[75%] ${item.badgeColor}`}
          title={item.fileName}
        >
          {item.fileName}
        </span>
        <span className="text-[10px] text-slate-400 tabular-nums shrink-0">
          p.{item.pageIndex + 1}
        </span>
      </div>
    </div>
  );
}

export function MergeTool() {
  const queuedToolPaths = useAppStore((s) => s.queuedToolPaths);
  const queuedToolSeq = useAppStore((s) => s.queuedToolSeq);
  const clearQueuedToolPaths = useAppStore((s) => s.clearQueuedToolPaths);
  const navigate = useAppStore((s) => s.navigate);

  const [sources, setSources] = useState<MergeSourceDoc[]>([]);
  const [granularity, setGranularity] = useState<'files' | 'pages'>('files');
  const [mixedPages, setMixedPages] = useState<MixedPageCard[]>([]);
  const [mixPagesDirty, setMixPagesDirty] = useState(false);
  const [confirmLeaveMixOpen, setConfirmLeaveMixOpen] = useState(false);

  const [saving, setSaving] = useState(false);
  const [saveOutcome, setSaveOutcome] = useState<SafeSaveOutcome | null>(null);
  const [saveError, setSaveError] = useState<SafeSaveError | null>(null);
  const { message: notice, show: showNotice, dismiss: dismissNotice } =
    useToast();

  const loadedPathsRef = useRef<Set<string>>(new Set());
  const nextIdCounter = useRef(1);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const appendPaths = async (paths: string[]) => {
    const newDocs: MergeSourceDoc[] = [];
    const skippedNames: string[] = [];
    for (const p of paths) {
      const key = p.toLowerCase();
      if (loadedPathsRef.current.has(key)) {
        const name = p.split(/[\\/]/).pop() ?? p;
        skippedNames.push(name);
        continue;
      }
      loadedPathsRef.current.add(key);

      let info: PdfDocumentInfo;
      try {
        info = await getPdfDocumentInfo(p, undefined, false);
      } catch (err) {
        loadedPathsRef.current.delete(key);
        setSaveError(normalizeSaveError(err));
        continue;
      }
      const idx = nextIdCounter.current++;
      newDocs.push({
        sourceId: `src_${idx}`,
        path: p,
        info,
        rangeFilter: '',
        badgeColor: BADGE_PALETTE[(idx - 1) % BADGE_PALETTE.length],
      });
    }

    if (skippedNames.length === 1) {
      showNotice(`"${skippedNames[0]}" is already in the merge list.`);
    } else if (skippedNames.length > 1) {
      showNotice(`${skippedNames.length} files are already in the merge list.`);
    }

    if (newDocs.length === 0) return;

    const addedLocked = newDocs.some((d) => d.info.needsPassword);
    setSources((prev) => [...prev, ...newDocs]);
    if (addedLocked && granularity === 'pages') {
      // Automatically return to File Order so the user can unlock the newly added PDF
      setGranularity('files');
      showNotice('Switched to File Order so you can unlock the password-protected PDF.');
    } else if (granularity === 'pages') {
      setMixedPages((prev) => [
        ...prev,
        ...expandSourcesToMixedPages(newDocs, nextIdCounter),
      ]);
    }
  };

  useEffect(() => {
    if (queuedToolPaths.length > 0) {
      const batch = [...queuedToolPaths];
      clearQueuedToolPaths();
      void appendPaths(batch);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedToolSeq]);

  const handlePickMore = async () => {
    const picked = await pickPdfFiles(true);
    if (picked.length > 0) {
      await appendPaths(picked);
    }
  };

  const handleUnlockSource = async (sourceId: string, password: string) => {
    const target = sources.find((s) => s.sourceId === sourceId);
    if (!target) return;
    const unlockedInfo = await getPdfDocumentInfo(target.path, password, false);
    setSources((prev) =>
      prev.map((s) =>
        s.sourceId === sourceId
          ? {
              ...s,
              password: unlockedInfo.needsPassword ? undefined : password,
              info: unlockedInfo,
            }
          : s
      )
    );
  };

  const handleRemoveSource = (sourceId: string) => {
    const removed = sources.find((s) => s.sourceId === sourceId);
    if (removed) {
      loadedPathsRef.current.delete(removed.path.toLowerCase());
    }
    setSources((prev) => prev.filter((s) => s.sourceId !== sourceId));
    setMixedPages((prev) => prev.filter((p) => p.sourceId !== sourceId));
  };

  const handleClearAll = () => {
    loadedPathsRef.current.clear();
    setSources([]);
    setMixedPages([]);
    setMixPagesDirty(false);
    setGranularity('files');
    setSaveOutcome(null);
    setSaveError(null);
  };

  const handleSortAZ = () => {
    setSources((prev) =>
      [...prev].sort((a, b) =>
        a.info.fileName.localeCompare(b.info.fileName, undefined, {
          numeric: true,
          sensitivity: 'base',
        })
      )
    );
  };

  const handleReverseFiles = () => {
    setSources((prev) => [...prev].reverse());
  };

  const switchToPageView = () => {
    setMixedPages(expandSourcesToMixedPages(sources, nextIdCounter));
    setMixPagesDirty(false);
    setGranularity('pages');
  };

  const requestSwitchToFileView = () => {
    if (granularity === 'files') return;
    if (mixPagesDirty) {
      setConfirmLeaveMixOpen(true);
    } else {
      setGranularity('files');
    }
  };

  const hasLockedSource = sources.some((s) => s.info.needsPassword);
  const erroredSource = sources.find(
    (s) => !s.info.needsPassword && Boolean(s.info.errorMessage)
  );

  const plannedRecipe = useMemo((): {
    ok: boolean;
    items: PageRecipeItem[];
    validationError: string | null;
  } => {
    if (sources.length === 0) {
      return { ok: false, items: [], validationError: null };
    }
    if (hasLockedSource) {
      return {
        ok: false,
        items: [],
        validationError: 'Unlock password-protected PDF(s) above before merging.',
      };
    }
    if (erroredSource) {
      return {
        ok: false,
        items: [],
        validationError: `"${erroredSource.info.fileName}" could not be read. Remove it to continue.`,
      };
    }

    if (granularity === 'pages') {
      const items: PageRecipeItem[] = mixedPages.map((p) => ({
        kind: 'source',
        sourceId: p.sourceId,
        pageIndex: p.pageIndex,
        extraRotationDegrees: p.extraRotationDegrees,
      }));
      return {
        ok: items.length > 0,
        items,
        validationError: items.length === 0 ? 'Add at least 1 page.' : null,
      };
    }

    if (sources.length === 1 && !sources[0].rangeFilter.trim()) {
      return {
        ok: false,
        items: [],
        validationError:
          'Add at least one more PDF to merge, or enter a page range to extract.',
      };
    }

    const items: PageRecipeItem[] = [];
    for (const src of sources) {
      const total = src.info.pages.length;
      if (total === 0) continue;
      if (src.rangeFilter.trim()) {
        const parsed = parsePageRangesClient(src.rangeFilter, total);
        if (!parsed.ok) {
          return {
            ok: false,
            items: [],
            validationError: `${src.info.fileName}: ${parsed.error}`,
          };
        }
        for (const p0 of parsed.pages0) {
          items.push({
            kind: 'source',
            sourceId: src.sourceId,
            pageIndex: p0,
            extraRotationDegrees: 0,
          });
        }
      } else {
        for (let p0 = 0; p0 < total; p0++) {
          items.push({
            kind: 'source',
            sourceId: src.sourceId,
            pageIndex: p0,
            extraRotationDegrees: 0,
          });
        }
      }
    }

    return {
      ok: items.length > 0,
      items,
      validationError: items.length === 0 ? 'No pages selected.' : null,
    };
  }, [sources, granularity, mixedPages, hasLockedSource]);

  const handleFileDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    setSources((prev) => {
      const oldIdx = prev.findIndex((i) => i.sourceId === active.id);
      const newIdx = prev.findIndex((i) => i.sourceId === over.id);
      return oldIdx >= 0 && newIdx >= 0 ? arrayMove(prev, oldIdx, newIdx) : prev;
    });
  };

  const handlePageDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    setMixPagesDirty(true);
    setMixedPages((prev) => {
      const oldIdx = prev.findIndex((i) => i.id === active.id);
      const newIdx = prev.findIndex((i) => i.id === over.id);
      return oldIdx >= 0 && newIdx >= 0 ? arrayMove(prev, oldIdx, newIdx) : prev;
    });
  };

  const handleMergeAndSave = async () => {
    if (!plannedRecipe.ok || sources.length === 0) return;
    setSaveError(null);
    setSaveOutcome(null);

    const suggested = await suggestOutputCopyPath(sources[0].path, '_merged');
    const chosenDest = await pickSavePdfDestination(
      suggested,
      'Save Merged PDF Copy'
    );
    if (!chosenDest) return;

    setSaving(true);
    try {
      const outcome = await assemblePdf({
        sources: sources.map((s) => ({
          sourceId: s.sourceId,
          path: s.path,
          password: s.password ?? null,
        })),
        items: plannedRecipe.items,
        destinationPath: chosenDest,
      });
      setSaveOutcome(outcome);
    } catch (err) {
      setSaveError(normalizeSaveError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-5xl mx-auto px-6 py-7">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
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
            <Combine className="w-5 h-5 text-rose-600 dark:text-rose-400" />
            <span>Merge PDF</span>
          </h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            Order whole files or switch to Page View to interleave, rotate, and
            trim individual pages across PDFs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {sources.length > 0 && !hasLockedSource && (
            <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-xs">
              <button
                type="button"
                onClick={requestSwitchToFileView}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md font-medium transition-colors ${
                  granularity === 'files'
                    ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-2xs'
                    : 'text-slate-500 dark:text-zinc-400'
                }`}
              >
                <List className="w-3.5 h-3.5" />
                <span>File Order</span>
              </button>
              <button
                type="button"
                onClick={switchToPageView}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md font-medium transition-colors ${
                  granularity === 'pages'
                    ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-2xs'
                    : 'text-slate-500 dark:text-zinc-400'
                }`}
              >
                <LayoutGrid className="w-3.5 h-3.5" />
                <span>Mix Pages</span>
              </button>
            </div>
          )}

          {sources.length > 0 && (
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
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 hover:border-rose-500/60 text-slate-800 dark:text-zinc-100 transition-colors"
          >
            <FilePlus2 className="w-4 h-4 text-rose-600 dark:text-rose-400" />
            <span>Add PDFs</span>
          </button>
        </div>
      </div>

      <SaveSuccessBanner
        outcome={saveOutcome}
        currentTool="merge"
        onDismiss={() => setSaveOutcome(null)}
      />
      <SaveErrorBanner
        error={saveError}
        onDismiss={() => setSaveError(null)}
      />

      {sources.length === 0 ? (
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
          className="p-14 rounded-2xl border-2 border-dashed border-slate-300 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/40 hover:border-rose-500/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/60 text-center cursor-pointer transition-colors"
        >
          <Combine className="w-9 h-9 text-rose-500 mx-auto mb-3" />
          <p className="text-sm font-semibold text-slate-800 dark:text-zinc-200">
            Select or drop 2 or more PDF files to merge
          </p>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1">
            Bookmarks and mixed page orientations are preserved automatically.
          </p>
        </div>
      ) : (
        <>
          {granularity === 'files' && sources.length > 1 && (
            <div className="mb-3 flex items-center justify-end gap-1.5 text-xs">
              <button
                type="button"
                onClick={handleSortAZ}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 hover:border-rose-500/50 text-slate-600 dark:text-zinc-300"
              >
                <ArrowDownAZ className="w-3.5 h-3.5" />
                <span>Sort A–Z</span>
              </button>
              <button
                type="button"
                onClick={handleReverseFiles}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 hover:border-rose-500/50 text-slate-600 dark:text-zinc-300"
              >
                <ArrowUpDown className="w-3.5 h-3.5" />
                <span>Reverse</span>
              </button>
            </div>
          )}

          {granularity === 'files' ? (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={handleFileDragEnd}
            >
              <SortableContext
                items={sources.map((s) => s.sourceId)}
                strategy={verticalListSortingStrategy}
              >
                <div className="space-y-2.5">
                  {sources.map((doc) => (
                    <SortableFileRow
                      key={doc.sourceId}
                      doc={doc}
                      onChangeRange={(val) =>
                        setSources((prev) =>
                          prev.map((s) =>
                            s.sourceId === doc.sourceId
                              ? { ...s, rangeFilter: val }
                              : s
                          )
                        )
                      }
                      onRemove={() => handleRemoveSource(doc.sourceId)}
                      onUnlock={(pwd) => handleUnlockSource(doc.sourceId, pwd)}
                    />
                  ))}
                </div>
              </SortableContext>
            </DndContext>
          ) : (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={handlePageDragEnd}
            >
              <SortableContext
                items={mixedPages.map((p) => p.id)}
                strategy={rectSortingStrategy}
              >
                <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 gap-3.5">
                  {mixedPages.map((item, index) => (
                    <SortableMixedPageTile
                      key={item.id}
                      item={item}
                      index={index}
                      canDelete={mixedPages.length > 1}
                      onRotate={(delta) => {
                        setMixPagesDirty(true);
                        setMixedPages((prev) =>
                          prev.map((p) =>
                            p.id === item.id
                              ? {
                                  ...p,
                                  extraRotationDegrees:
                                    p.extraRotationDegrees + delta,
                                }
                              : p
                          )
                        );
                      }}
                      onDelete={() => {
                        setMixPagesDirty(true);
                        setMixedPages((prev) =>
                          prev.filter((p) => p.id !== item.id)
                        );
                      }}
                    />
                  ))}
                </div>
              </SortableContext>
            </DndContext>
          )}

          {/* Action Footer */}
          <div className="sticky bottom-4 z-20 mt-6 p-4 rounded-xl bg-white/95 dark:bg-zinc-900/95 backdrop-blur-sm border border-slate-200 dark:border-zinc-800 shadow-lg flex flex-wrap items-center justify-between gap-4">
            <div className="text-xs">
              <span className="font-semibold text-slate-900 dark:text-zinc-100">
                {sources.length} source PDF{sources.length === 1 ? '' : 's'} •{' '}
                {plannedRecipe.items.length} output page
                {plannedRecipe.items.length === 1 ? '' : 's'}
              </span>
              {plannedRecipe.validationError && (
                <p className="text-rose-600 dark:text-rose-400 mt-0.5">
                  {plannedRecipe.validationError}
                </p>
              )}
            </div>

            <button
              type="button"
              disabled={!plannedRecipe.ok || saving}
              onClick={handleMergeAndSave}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 disabled:opacity-45 text-white shadow-xs transition-colors"
            >
              <Save className="w-4 h-4" />
              <span>
                {saving ? 'Merging & Verifying...' : 'Merge & Save Copy...'}
              </span>
            </button>
          </div>
        </>
      )}

      {confirmLeaveMixOpen && (
        <ConfirmModal
          title="Switch Back to File Order?"
          message="Your custom page order, rotations, and removals in Mix Pages will be discarded when returning to File Order."
          confirmLabel="Discard Mix Changes"
          onConfirm={() => {
            setConfirmLeaveMixOpen(false);
            setMixPagesDirty(false);
            setGranularity('files');
          }}
          onCancel={() => setConfirmLeaveMixOpen(false)}
        />
      )}

      <ToastBanner message={notice} onDismiss={dismissNotice} />
    </div>
  );
}

function expandSourcesToMixedPages(
  docs: MergeSourceDoc[],
  counterRef: React.MutableRefObject<number>
): MixedPageCard[] {
  const cards: MixedPageCard[] = [];
  for (const src of docs) {
    if (src.info.needsPassword) continue;
    const total = src.info.pages.length;
    let indices: number[] = [];
    if (src.rangeFilter.trim()) {
      const parsed = parsePageRangesClient(src.rangeFilter, total);
      if (parsed.ok) indices = parsed.pages0;
    }
    if (indices.length === 0) {
      indices = Array.from({ length: total }, (_, i) => i);
    }
    for (const pageIndex of indices) {
      cards.push({
        id: `mp_${counterRef.current++}`,
        sourceId: src.sourceId,
        fileName: src.info.fileName,
        badgeColor: src.badgeColor,
        docPath: src.path,
        password: src.password,
        pageIndex,
        extraRotationDegrees: 0,
      });
    }
  }
  return cards;
}
