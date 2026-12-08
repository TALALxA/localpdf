import { useEffect, useRef, useState } from 'react';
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
  FilePlus,
  FilePlus2,
  GripVertical,
  LayoutPanelTop,
  RotateCcw,
  RotateCw,
  Save,
  Trash2,
  Undo2,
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
      fileName: string;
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

function SortableOrganizeTile({
  card,
  orderIndex,
  selected,
  canDelete,
  onSelect,
  onRotate,
  onDelete,
}: {
  card: OrganizeCard;
  orderIndex: number;
  selected: boolean;
  canDelete: boolean;
  onSelect: (e: React.MouseEvent) => void;
  onRotate: (delta: number) => void;
  onDelete: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition } =
    useSortable({ id: card.id });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const rotLabel = ((card.extraRotationDegrees % 360) + 360) % 360;

  return (
    <div
      ref={setNodeRef}
      style={style}
      onClick={onSelect}
      className={`group p-2.5 rounded-xl border transition-all cursor-pointer select-none flex flex-col ${
        selected
          ? 'bg-sky-50/80 dark:bg-sky-950/30 border-sky-500 ring-1 ring-sky-500'
          : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700'
      }`}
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
            onClick={() => onRotate(-90)}
            title="Rotate 90° left"
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-500"
          >
            <RotateCcw className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={() => onRotate(90)}
            title="Rotate 90° right"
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
  const navigate = useAppStore((s) => s.navigate);

  const [sources, setSources] = useState<SourceEntry[]>([]);
  const [cards, setCards] = useState<OrganizeCard[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lastClickedIdx, setLastClickedIdx] = useState<number | null>(null);

  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveOutcome, setSaveOutcome] = useState<SafeSaveOutcome | null>(null);
  const [saveError, setSaveError] = useState<SafeSaveError | null>(null);

  const counterRef = useRef(1);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } })
  );

  const loadPrimaryPdf = async (path: string, password?: string) => {
    const info = await getPdfDocumentInfo(path, password, false);
    const srcId = 'primary';
    const entry: SourceEntry = {
      sourceId: srcId,
      path,
      password: info.needsPassword ? undefined : password,
      info,
    };
    setSources([entry]);
    setSelectedIds(new Set());
    setSaveOutcome(null);
    setSaveError(null);

    if (!info.needsPassword) {
      setCards(
        info.pages.map((p) => ({
          id: `card_${counterRef.current++}`,
          kind: 'source',
          sourceId: srcId,
          docPath: path,
          fileName: info.fileName,
          password,
          pageIndex: p.pageIndex,
          widthPts: p.widthPts,
          heightPts: p.heightPts,
          extraRotationDegrees: 0,
        }))
      );
    } else {
      setCards([]);
    }
  };

  useEffect(() => {
    if (queuedToolPaths[0]) {
      void loadPrimaryPdf(queuedToolPaths[0]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedToolPaths[0]]);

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
    const srcId = `ins_${counterRef.current++}`;
    setSources((prev) => [...prev, { sourceId: srcId, path: picked[0], info }]);

    const newCards: OrganizeCard[] = info.pages.map((p) => ({
      id: `card_${counterRef.current++}`,
      kind: 'source',
      sourceId: srcId,
      docPath: picked[0],
      fileName: info.fileName,
      pageIndex: p.pageIndex,
      widthPts: p.widthPts,
      heightPts: p.heightPts,
      extraRotationDegrees: 0,
    }));

    insertCardsAfterSelection(newCards);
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
  };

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
      return;
    }

    if (e.ctrlKey || e.metaKey) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(cardId)) next.delete(cardId);
        else next.add(cardId);
        return next;
      });
    } else {
      setSelectedIds(new Set([cardId]));
    }
    setLastClickedIdx(index);
  };

  const rotateSelected = (delta: number) => {
    if (selectedIds.size === 0) return;
    setCards((prev) =>
      prev.map((c) =>
        selectedIds.has(c.id)
          ? { ...c, extraRotationDegrees: c.extraRotationDegrees + delta }
          : c
      )
    );
  };

  const deleteSelected = () => {
    if (selectedIds.size === 0 || selectedIds.size >= cards.length) return;
    setCards((prev) => prev.filter((c) => !selectedIds.has(c.id)));
    setSelectedIds(new Set());
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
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
      setSaveOutcome(outcome);
      // Reload clean replaced document state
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
            <span>Back to Tool Hub</span>
          </button>
          <h1 className="text-xl font-bold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
            <LayoutPanelTop className="w-5 h-5 text-sky-600 dark:text-sky-400" />
            <span>Organize Pages</span>
          </h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            Drag pages to reorder, Ctrl/Shift+Click to batch rotate or delete,
            or insert blank pages and other PDFs.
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
          {/* Action Toolbar */}
          <div className="mb-4 p-3 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={selectedIds.size === 0}
                onClick={() => rotateSelected(-90)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 disabled:opacity-40"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Rotate Left</span>
              </button>
              <button
                type="button"
                disabled={selectedIds.size === 0}
                onClick={() => rotateSelected(90)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 disabled:opacity-40"
              >
                <RotateCw className="w-3.5 h-3.5" />
                <span>Rotate Right</span>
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
              <button
                type="button"
                onClick={() =>
                  setSelectedIds(
                    selectedIds.size === cards.length
                      ? new Set()
                      : new Set(cards.map((c) => c.id))
                  )
                }
                className="px-2 py-1 text-slate-500 hover:text-slate-900 dark:hover:text-zinc-200"
              >
                {selectedIds.size === cards.length ? 'Clear' : 'Select All'}
              </button>
              <button
                type="button"
                onClick={() =>
                  loadPrimaryPdf(primarySource.path, primarySource.password)
                }
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-zinc-800"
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
                    canDelete={cards.length > 1}
                    onSelect={(e) => handleTileClick(e, card.id, idx)}
                    onRotate={(delta) =>
                      setCards((prev) =>
                        prev.map((c) =>
                          c.id === card.id
                            ? {
                                ...c,
                                extraRotationDegrees:
                                  c.extraRotationDegrees + delta,
                              }
                            : c
                        )
                      )
                    }
                    onDelete={() => {
                      if (cards.length <= 1) return;
                      setCards((prev) => prev.filter((c) => c.id !== card.id));
                      setSelectedIds((prev) => {
                        const n = new Set(prev);
                        n.delete(card.id);
                        return n;
                      });
                    }}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>

          {/* Safe Save Footer */}
          <div className="mt-6 p-4 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-4">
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
    </div>
  );
}
