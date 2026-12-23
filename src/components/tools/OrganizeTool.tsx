import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DndContext,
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
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  ArrowLeft,
  Check,
  FilePlus,
  FilePlus2,
  GripVertical,
  LayoutPanelTop,
  RotateCw,
  Save,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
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
import {
  InlinePasswordCard,
  LazyPageThumbnail,
  ReplaceOriginalConfirmModal,
  SaveErrorBanner,
  SaveSuccessBanner,
} from './ToolCommon';

interface SourceEntry {
  sourceId: string;
  path: string;
  password?: string;
  info: PdfDocumentInfo;
}

type OrganizeCard =
  | {
      id: string;
      kind: 'source';
      sourceId: string;
      docPath: string;
      password?: string;
      pageIndex: number;
      widthPts: number;
      heightPts: number;
      extraRotationDegrees: number;
    }
  | {
      id: string;
      kind: 'blank';
      widthPts: number;
      heightPts: number;
      extraRotationDegrees: number;
    };

interface UndoSnapshot {
  sources: SourceEntry[];
  cards: OrganizeCard[];
  selectedIds: Set<string>;
}

interface FeedbackToast {
  id: number;
  message: string;
  undoSnapshot: UndoSnapshot;
}

function SortableOrganizeTile({
  card,
  orderIndex,
  selected,
  anySelected,
  highlighted,
  canDelete,
  onRegisterElement,
  onSelect,
  onRotate,
  onDelete,
}: {
  card: OrganizeCard;
  orderIndex: number;
  selected: boolean;
  anySelected: boolean;
  highlighted: boolean;
  canDelete: boolean;
  onRegisterElement: (id: string, el: HTMLDivElement | null) => void;
  onSelect: (e: React.MouseEvent) => void;
  onRotate: () => void;
  onDelete: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition } =
    useSortable({ id: card.id });

  const setCombinedRef = useCallback(
    (el: HTMLDivElement | null) => {
      setNodeRef(el);
      onRegisterElement(card.id, el);
    },
    [setNodeRef, onRegisterElement, card.id]
  );

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const rotLabel = ((card.extraRotationDegrees % 360) + 360) % 360;

  return (
    <div
      ref={setCombinedRef}
      style={style}
      onClick={onSelect}
      className={`group p-2.5 rounded-xl border transition-all cursor-pointer select-none flex flex-col ${
        selected
          ? 'bg-sky-50/80 dark:bg-sky-950/30 border-sky-500 ring-1 ring-sky-500'
          : highlighted
            ? 'bg-sky-50/70 dark:bg-sky-950/35 border-sky-500'
            : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700'
      } ${highlighted ? 'animate-card-insert' : ''}`}
    >
      <div className="flex items-center justify-between gap-1 mb-1.5">
        <span
          {...attributes}
          {...listeners}
          onClick={(e) => e.stopPropagation()}
          className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-700 dark:text-zinc-300 cursor-grab active:cursor-grabbing"
          title="Drag to reorder"
        >
          <GripVertical className="w-3.5 h-3.5 text-slate-400" />
          {orderIndex + 1}
        </span>

        <div
          className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={onRotate}
            title="Rotate 90°"
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-500"
          >
            <RotateCw className="w-3 h-3" />
          </button>
          <button
            type="button"
            disabled={!canDelete}
            onClick={onDelete}
            title={
              canDelete ? 'Delete page' : 'At least 1 page must remain in PDF'
            }
            className="p-1 rounded hover:bg-rose-500/15 text-slate-500 hover:text-rose-600 disabled:opacity-30"
          >
            <Trash2 className="w-3 h-3" />
          </button>
        </div>
      </div>

      <div className="relative">
        <span
          aria-hidden="true"
          className={`absolute top-1.5 left-1.5 z-10 w-5 h-5 rounded-full flex items-center justify-center border transition-all ${
            selected
              ? 'bg-sky-500 border-sky-500 text-white shadow-xs opacity-100'
              : anySelected
                ? 'bg-white/90 dark:bg-zinc-900/90 border-slate-300 dark:border-zinc-600 opacity-100'
                : 'bg-white/90 dark:bg-zinc-900/90 border-slate-300 dark:border-zinc-600 opacity-0 group-hover:opacity-100'
          }`}
        >
          {selected && <Check className="w-3 h-3 stroke-[3]" />}
        </span>
        {card.kind === 'source' ? (
          <LazyPageThumbnail
            docPath={card.docPath}
            password={card.password}
            pageIndex={card.pageIndex}
            extraRotationDegrees={card.extraRotationDegrees}
          />
        ) : (
          <div className="w-full aspect-[1/1.36] rounded-lg bg-white dark:bg-zinc-950 border border-dashed border-slate-300 dark:border-zinc-700 flex items-center justify-center text-[11px] text-slate-400">
            Blank Page
          </div>
        )}
        {rotLabel !== 0 && (
          <span className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded bg-slate-900/80 text-white text-[10px] font-medium">
            +{rotLabel}°
          </span>
        )}
      </div>

      <div className="mt-1.5 flex items-center justify-between text-[10px] text-slate-400">
        <span className="truncate">
          {card.kind === 'source' ? `Orig p.${card.pageIndex + 1}` : 'Blank'}
        </span>
      </div>
    </div>
  );
}

export function OrganizeTool() {
  const queuedToolPaths = useAppStore((s) => s.queuedToolPaths);
  const queuedToolPassword = useAppStore((s) => s.queuedToolPassword);
  const navigate = useAppStore((s) => s.navigate);

  const [sources, setSources] = useState<SourceEntry[]>([]);
  const [cards, setCards] = useState<OrganizeCard[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lastClickedIdx, setLastClickedIdx] = useState<number | null>(null);
  const [highlightedIds, setHighlightedIds] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState<FeedbackToast | null>(null);

  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveOutcome, setSaveOutcome] = useState<SafeSaveOutcome | null>(null);
  const [saveError, setSaveError] = useState<SafeSaveError | null>(null);

  const counterRef = useRef(1);
  const cardElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const pendingScrollCardIdRef = useRef<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } })
  );

  const registerCardElement = useCallback(
    (id: string, el: HTMLDivElement | null) => {
      if (el) {
        cardElementsRef.current.set(id, el);
      } else {
        cardElementsRef.current.delete(id);
      }
    },
    []
  );

  const clearFeedbackTimers = useCallback(() => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearFeedbackTimers, [clearFeedbackTimers]);

  useEffect(() => {
    const targetId = pendingScrollCardIdRef.current;
    if (!targetId) return;
    const targetEl = cardElementsRef.current.get(targetId);
    if (!targetEl) return;

    pendingScrollCardIdRef.current = null;
    targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [cards]);

  const showToast = (message: string, undoSnapshot: UndoSnapshot) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToast({ id: Date.now(), message, undoSnapshot });
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 4000);
  };

  const dismissToast = () => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  };

  const handleUndoToast = () => {
    if (!toast) return;
    const { sources: prevSources, cards: prevCards, selectedIds: prevSelected } =
      toast.undoSnapshot;
    setSources(prevSources);
    setCards(prevCards);
    setSelectedIds(new Set(prevSelected));
    setLastClickedIdx(null);
    dismissToast();
  };

  const buildInitialCards = (entry: SourceEntry): OrganizeCard[] =>
    entry.info.pages.map((p) => ({
      id: `card_${counterRef.current++}`,
      kind: 'source',
      sourceId: entry.sourceId,
      docPath: entry.path,
      password: entry.password,
      pageIndex: p.pageIndex,
      widthPts: p.widthPts,
      heightPts: p.heightPts,
      extraRotationDegrees: 0,
    }));

  const loadPrimaryPdf = async (path: string, password?: string) => {
    const info = await getPdfDocumentInfo(path, password, false);
    const srcId = 'primary';
    const entry: SourceEntry = {
      sourceId: srcId,
      path,
      password: info.needsPassword ? undefined : password,
      info,
    };
    clearFeedbackTimers();
    pendingScrollCardIdRef.current = null;
    setSources([entry]);
    setSelectedIds(new Set());
    setLastClickedIdx(null);
    setHighlightedIds(new Set());
    setToast(null);
    setSaveOutcome(null);
    setSaveError(null);

    if (!info.needsPassword) {
      setCards(buildInitialCards(entry));
    } else {
      setCards([]);
    }
  };

  useEffect(() => {
    if (queuedToolPaths[0]) {
      void loadPrimaryPdf(queuedToolPaths[0], queuedToolPassword);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedToolPaths[0], queuedToolPassword]);

  const primarySource = sources[0] ?? null;

  const handlePickPrimary = async () => {
    const picked = await pickPdfFiles(false);
    if (picked[0]) {
      await loadPrimaryPdf(picked[0]);
    }
  };

  const handleInsertAnotherPdf = async () => {
    const picked = await pickPdfFiles(false);
    if (!picked[0]) return;
    const info = await getPdfDocumentInfo(picked[0], undefined, false);
    if (info.needsPassword) {
      setSaveError({
        code: 'IO_ERROR',
        message: `'${info.fileName}' is password-protected. Use Merge PDF to unlock and combine encrypted documents.`,
      });
      return;
    }
    const newEntry: SourceEntry = {
      sourceId: `ins_${counterRef.current++}`,
      path: picked[0],
      info,
    };
    setSources((prev) => [...prev, newEntry]);
    insertCardsAfterSelection(buildInitialCards(newEntry));
  };

  const handleInsertBlankPage = () => {
    const refCard =
      cards.find((c) => selectedIds.has(c.id)) ?? cards[cards.length - 1];
    const widthPts = refCard ? refCard.widthPts : 595.0;
    const heightPts = refCard ? refCard.heightPts : 842.0;

    insertCardsAfterSelection([
      {
        id: `card_${counterRef.current++}`,
        kind: 'blank',
        widthPts,
        heightPts,
        extraRotationDegrees: 0,
      },
    ]);
  };

  const insertCardsAfterSelection = (toInsert: OrganizeCard[]) => {
    if (toInsert.length === 0) return;

    dismissToast();
    pendingScrollCardIdRef.current = toInsert[0].id;
    setCards((prev) => {
      if (selectedIds.size === 0) return [...prev, ...toInsert];
      let lastSelIdx = -1;
      prev.forEach((c, idx) => {
        if (selectedIds.has(c.id)) lastSelIdx = idx;
      });
      if (lastSelIdx < 0) return [...prev, ...toInsert];
      return [
        ...prev.slice(0, lastSelIdx + 1),
        ...toInsert,
        ...prev.slice(lastSelIdx + 1),
      ];
    });

    setHighlightedIds(new Set(toInsert.map((c) => c.id)));
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedIds(new Set());
      highlightTimerRef.current = null;
    }, 1700);
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selectedIds.size > 0) {
        setSelectedIds(new Set());
        setLastClickedIdx(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedIds.size]);

  const handleTileClick = (e: React.MouseEvent, cardId: string, index: number) => {
    if (e.shiftKey && lastClickedIdx !== null) {
      const start = Math.min(lastClickedIdx, index);
      const end = Math.max(lastClickedIdx, index);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (let i = start; i <= end; i++) {
          if (cards[i]) next.add(cards[i].id);
        }
        return next;
      });
      setLastClickedIdx(index);
      return;
    }

    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(cardId)) next.delete(cardId);
      else next.add(cardId);
      return next;
    });
    setLastClickedIdx(index);
  };

  const rotateSelected = () => {
    if (selectedIds.size === 0) return;
    dismissToast();
    setCards((prev) =>
      prev.map((c) =>
        selectedIds.has(c.id)
          ? { ...c, extraRotationDegrees: c.extraRotationDegrees + 90 }
          : c
      )
    );
  };

  const deleteSelected = () => {
    if (selectedIds.size === 0 || selectedIds.size >= cards.length) return;
    const snapshot = {
      sources,
      cards,
      selectedIds: new Set(selectedIds),
    };
    const count = selectedIds.size;
    const singleIndex =
      count === 1 ? cards.findIndex((c) => selectedIds.has(c.id)) : -1;

    setCards((prev) => prev.filter((c) => !selectedIds.has(c.id)));
    setSelectedIds(new Set());
    setLastClickedIdx(null);
    showToast(
      count === 1 && singleIndex >= 0
        ? `Page ${singleIndex + 1} deleted`
        : `${count} pages deleted`,
      snapshot
    );
  };

  const deleteSingleCard = (cardId: string, index: number) => {
    if (cards.length <= 1) return;
    const snapshot = {
      sources,
      cards,
      selectedIds: new Set(selectedIds),
    };
    setCards((prev) => prev.filter((c) => c.id !== cardId));
    setSelectedIds((prev) => {
      const n = new Set(prev);
      n.delete(cardId);
      return n;
    });
    setLastClickedIdx(null);
    showToast(`Page ${index + 1} deleted`, snapshot);
  };

  const hasChanges =
    primarySource !== null &&
    !primarySource.info.needsPassword &&
    (cards.length !== primarySource.info.pages.length ||
      cards.some(
        (card, idx) =>
          card.kind !== 'source' ||
          card.sourceId !== primarySource.sourceId ||
          card.pageIndex !== idx ||
          ((card.extraRotationDegrees % 360) + 360) % 360 !== 0
      ));

  const handleReset = () => {
    if (!primarySource || !hasChanges) return;
    const snapshot = {
      sources,
      cards,
      selectedIds: new Set(selectedIds),
    };
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    pendingScrollCardIdRef.current = null;
    setSources([primarySource]);
    setCards(buildInitialCards(primarySource));
    setSelectedIds(new Set());
    setLastClickedIdx(null);
    setHighlightedIds(new Set());
    setSaveOutcome(null);
    setSaveError(null);
    showToast('Reset to original pages', snapshot);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    dismissToast();
    setCards((prev) => {
      const oldIdx = prev.findIndex((c) => c.id === active.id);
      const newIdx = prev.findIndex((c) => c.id === over.id);
      return oldIdx >= 0 && newIdx >= 0 ? arrayMove(prev, oldIdx, newIdx) : prev;
    });
  };

  const buildRecipeItems = (): PageRecipeItem[] =>
    cards.map((c) =>
      c.kind === 'source'
        ? {
            kind: 'source',
            sourceId: c.sourceId,
            pageIndex: c.pageIndex,
            extraRotationDegrees: c.extraRotationDegrees,
          }
        : {
            kind: 'blank',
            widthPts: c.widthPts,
            heightPts: c.heightPts,
            extraRotationDegrees: c.extraRotationDegrees,
          }
    );

  const handleSaveAsCopy = async () => {
    if (!primarySource || cards.length === 0) return;
    dismissToast();
    setSaveError(null);
    setSaveOutcome(null);

    const suggested = await suggestOutputCopyPath(
      primarySource.path,
      '_organized'
    );
    const chosen = await pickSavePdfDestination(
      suggested,
      'Save Organized PDF Copy'
    );
    if (!chosen) return;

    setSaving(true);
    try {
      const outcome = await assemblePdf({
        sources: sources.map((s) => ({
          sourceId: s.sourceId,
          path: s.path,
          password: s.password ?? null,
        })),
        items: buildRecipeItems(),
        destinationPath: chosen,
      });
      setSaveOutcome(outcome);
    } catch (err) {
      setSaveError(normalizeSaveError(err));
    } finally {
      setSaving(false);
    }
  };

  const executeReplaceOriginal = async () => {
    if (!primarySource || cards.length === 0) return;
    dismissToast();
    setConfirmReplaceOpen(false);
    setSaveError(null);
    setSaveOutcome(null);
    setSaving(true);

    try {
      const outcome = await assemblePdf({
        sources: sources.map((s) => ({
          sourceId: s.sourceId,
          path: s.path,
          password: s.password ?? null,
        })),
        items: buildRecipeItems(),
        replaceOriginalPath: primarySource.path,
      });
      await loadPrimaryPdf(primarySource.path);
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
            <LayoutPanelTop className="w-5 h-5 text-sky-600 dark:text-sky-400" />
            <span>Organize Pages</span>
          </h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            Drag pages to reorder, rotate, delete, or insert pages.
          </p>
        </div>

        <button
          type="button"
          onClick={handlePickPrimary}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 hover:border-sky-500/60 text-slate-800 dark:text-zinc-100 transition-colors"
        >
          <FilePlus2 className="w-4 h-4 text-sky-600 dark:text-sky-400" />
          <span>{primarySource ? 'Switch PDF...' : 'Select PDF...'}</span>
        </button>
      </div>

      <SaveSuccessBanner
        outcome={saveOutcome}
        onDismiss={() => setSaveOutcome(null)}
      />
      <SaveErrorBanner
        error={saveError}
        onRetryReplace={executeReplaceOriginal}
        onFallbackSaveCopy={handleSaveAsCopy}
        onDismiss={() => setSaveError(null)}
      />

      {!primarySource ? (
        <div
          onClick={handlePickPrimary}
          className="p-14 rounded-2xl border-2 border-dashed border-slate-300 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/40 hover:border-sky-500/60 text-center cursor-pointer transition-colors"
        >
          <LayoutPanelTop className="w-9 h-9 text-sky-500 mx-auto mb-3" />
          <p className="text-sm font-semibold text-slate-800 dark:text-zinc-200">
            Select or drop a PDF to organize its pages
          </p>
        </div>
      ) : primarySource.info.needsPassword ? (
        <InlinePasswordCard
          fileName={primarySource.info.fileName}
          errorMessage={primarySource.info.errorMessage}
          onUnlock={(pwd) => loadPrimaryPdf(primarySource.path, pwd)}
        />
      ) : (
        <>
          {/* Action Toolbar (pinned while scrolling long documents) */}
          <div className="sticky top-3 z-20 mb-4 p-3 rounded-xl bg-white/95 dark:bg-zinc-900/95 backdrop-blur-sm border border-slate-200 dark:border-zinc-800 shadow-sm flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={selectedIds.size === 0}
                onClick={rotateSelected}
                title="Rotate selected pages 90°"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 disabled:opacity-40"
              >
                <RotateCw className="w-3.5 h-3.5" />
                <span>Rotate</span>
              </button>
              <button
                type="button"
                disabled={
                  selectedIds.size === 0 || selectedIds.size >= cards.length
                }
                onClick={deleteSelected}
                title={
                  selectedIds.size >= cards.length
                    ? 'Cannot delete every page in the PDF'
                    : 'Delete selected pages'
                }
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-zinc-800 hover:bg-rose-500/15 hover:text-rose-600 disabled:opacity-40"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Delete ({selectedIds.size})</span>
              </button>

              <div className="h-4 w-px bg-slate-200 dark:bg-zinc-700 mx-1" />

              <button
                type="button"
                onClick={handleInsertBlankPage}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700"
              >
                <FilePlus className="w-3.5 h-3.5" />
                <span>+ Blank Page</span>
              </button>
              <button
                type="button"
                onClick={handleInsertAnotherPdf}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700"
              >
                <FilePlus2 className="w-3.5 h-3.5" />
                <span>+ Insert PDF...</span>
              </button>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-slate-500 dark:text-zinc-400 font-medium tabular-nums">
                {cards.length} {cards.length === 1 ? 'page' : 'pages'}
                {selectedIds.size > 0 ? ` · ${selectedIds.size} selected` : ''}
              </span>

              <div className="h-4 w-px bg-slate-200 dark:bg-zinc-700" />

              {selectedIds.size < cards.length && (
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set(cards.map((c) => c.id)))}
                  className="px-2 py-1 text-slate-500 hover:text-slate-900 dark:hover:text-zinc-200"
                >
                  Select All
                </button>
              )}
              {selectedIds.size > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedIds(new Set());
                    setLastClickedIdx(null);
                  }}
                  className="px-2 py-1 text-slate-500 hover:text-slate-900 dark:hover:text-zinc-200"
                >
                  Clear
                </button>
              )}
              <button
                type="button"
                disabled={!hasChanges}
                onClick={handleReset}
                title={
                  hasChanges
                    ? 'Reset all page changes'
                    : 'No changes to reset'
                }
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-40"
              >
                <Undo2 className="w-3.5 h-3.5" />
                <span>Reset</span>
              </button>
            </div>
          </div>

          {/* Sortable Page Grid */}
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
          >
            <SortableContext
              items={cards.map((c) => c.id)}
              strategy={rectSortingStrategy}
            >
              <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 gap-3.5">
                {cards.map((card, idx) => (
                  <SortableOrganizeTile
                    key={card.id}
                    card={card}
                    orderIndex={idx}
                    selected={selectedIds.has(card.id)}
                    anySelected={selectedIds.size > 0}
                    highlighted={highlightedIds.has(card.id)}
                    canDelete={cards.length > 1}
                    onRegisterElement={registerCardElement}
                    onSelect={(e) => handleTileClick(e, card.id, idx)}
                    onRotate={() => {
                      dismissToast();
                      setCards((prev) =>
                        prev.map((c) =>
                          c.id === card.id
                            ? {
                                ...c,
                                extraRotationDegrees:
                                  c.extraRotationDegrees + 90,
                              }
                            : c
                        )
                      );
                    }}
                    onDelete={() => deleteSingleCard(card.id, idx)}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>

          {/* Safe Save Footer (pinned at bottom of viewport while scrolling) */}
          <div className="sticky bottom-4 z-20 mt-6 p-4 rounded-xl bg-white/95 dark:bg-zinc-900/95 backdrop-blur-sm border border-slate-200 dark:border-zinc-800 shadow-lg flex flex-wrap items-center justify-between gap-4">
            <div className="text-xs text-slate-600 dark:text-zinc-300">
              <span className="font-semibold text-slate-900 dark:text-zinc-100">
                {primarySource.info.fileName}
              </span>{' '}
              • {cards.length} output page{cards.length === 1 ? '' : 's'}
            </div>

            <div className="flex items-center gap-2.5">
              {!primarySource.info.isEncrypted && (
                <button
                  type="button"
                  disabled={saving || cards.length === 0}
                  onClick={() => setConfirmReplaceOpen(true)}
                  className="px-3.5 py-2.5 rounded-xl text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-200 disabled:opacity-45 transition-colors"
                >
                  Replace Original
                </button>
              )}
              <button
                type="button"
                disabled={saving || cards.length === 0}
                onClick={handleSaveAsCopy}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 disabled:opacity-45 text-white shadow-xs transition-colors"
              >
                <Save className="w-4 h-4" />
                <span>{saving ? 'Saving...' : 'Save as Copy...'}</span>
              </button>
            </div>
          </div>
        </>
      )}

      {confirmReplaceOpen && primarySource && (
        <ReplaceOriginalConfirmModal
          fileName={primarySource.info.fileName}
          onCancel={() => setConfirmReplaceOpen(false)}
          onConfirm={executeReplaceOriginal}
        />
      )}

      {toast && (
        <div
          key={toast.id}
          role="status"
          aria-live="polite"
          className="fixed bottom-24 left-1/2 -translate-x-1/2 z-40 flex items-center gap-3 px-4 py-2.5 rounded-xl bg-slate-900 dark:bg-zinc-800 text-white text-xs font-medium shadow-lg border border-slate-700/60 dark:border-zinc-700"
        >
          <span>{toast.message}</span>
          <button
            type="button"
            onClick={handleUndoToast}
            className="px-2 py-0.5 rounded-md bg-sky-500/20 hover:bg-sky-500/35 text-sky-300 font-semibold transition-colors"
          >
            Undo
          </button>
          <button
            type="button"
            onClick={dismissToast}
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
