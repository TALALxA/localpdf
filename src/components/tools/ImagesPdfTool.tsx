import { useCallback, useEffect, useRef, useState } from 'react';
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
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  ArrowDownAZ,
  ArrowLeft,
  ArrowUpDown,
  CheckCircle2,
  FileImage,
  FilePlus2,
  FileText,
  FolderOpen,
  ImagePlus,
  RotateCw,
  Trash2,
  X,
} from 'lucide-react';
import { formatFileSize } from '../../lib/format';
import {
  exportPdfToImages,
  getPdfDocumentInfo,
  imagesToPdf,
  normalizeSaveError,
  pickFolder,
  pickImageFiles,
  pickPdfFiles,
  pickSavePdfDestination,
  renderImageThumbnailBlobUrl,
  revealInExplorer,
  subscribeExportImagesProgress,
  suggestOutputCopyPath,
} from '../../lib/ipc';
import type {
  ExportPdfImagesResult,
  PdfDocumentInfo,
  SafeSaveError,
  SafeSaveOutcome,
} from '../../lib/types';
import { useAppStore } from '../../stores/appStore';
import { ToastBanner, useToast } from '../common/ToastBanner';
import {
  InlinePasswordCard,
  SaveErrorBanner,
  SaveSuccessBanner,
} from './ToolCommon';

interface QueuedImageCard {
  id: string;
  path: string;
  fileName: string;
  rotationDegrees: number;
}

const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];
function isImagePath(p: string): boolean {
  const lower = p.toLowerCase();
  return IMAGE_EXTS.some((ext) => lower.endsWith(ext));
}

function ImageThumbPreview({
  path,
  rotationDegrees,
}: {
  path: string;
  rotationDegrees: number;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const urlRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    renderImageThumbnailBlobUrl(path, 260)
      .then((nextUrl) => {
        if (cancelled) {
          URL.revokeObjectURL(nextUrl);
          return;
        }
        if (urlRef.current) URL.revokeObjectURL(urlRef.current);
        urlRef.current = nextUrl;
        setUrl(nextUrl);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
    };
  }, [path]);

  return (
    <div className="w-full aspect-[4/3] bg-slate-100 dark:bg-zinc-950 rounded-lg overflow-hidden flex items-center justify-center">
      {url ? (
        <img
          src={url}
          alt={path.split(/[\\/]/).pop() ?? 'Image'}
          draggable={false}
          style={{
            transform: rotationDegrees ? `rotate(${rotationDegrees}deg)` : undefined,
          }}
          className="max-w-full max-h-full object-contain transition-transform duration-150"
        />
      ) : (
        <FileImage className="w-6 h-6 text-slate-300 dark:text-zinc-700" />
      )}
    </div>
  );
}

function SortableImageCard({
  item,
  index,
  onRotate,
  onRemove,
}: {
  item: QueuedImageCard;
  index: number;
  onRotate: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: item.id });

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
      }}
      className={`group relative rounded-xl p-2.5 bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xs flex flex-col gap-2 ${
        isDragging ? 'opacity-60 ring-2 ring-indigo-500 z-20' : ''
      }`}
    >
      <div
        {...attributes}
        {...listeners}
        className="cursor-grab active:cursor-grabbing"
        title="Drag to reorder"
      >
        <ImageThumbPreview
          path={item.path}
          rotationDegrees={item.rotationDegrees}
        />
      </div>

      <div className="flex items-center justify-between gap-1.5 min-w-0">
        <div className="min-w-0 flex items-center gap-1.5">
          <span className="px-1.5 py-0.5 rounded bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 text-[10px] font-bold tabular-nums shrink-0">
            {index + 1}
          </span>
          <span
            className="text-xs font-medium text-slate-800 dark:text-zinc-200 truncate"
            title={item.path}
          >
            {item.fileName}
          </span>
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={() => onRotate(item.id)}
            aria-label={`Rotate ${item.fileName} 90 degrees`}
            title="Rotate 90° CW"
            className="p-1 rounded text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-slate-100 dark:hover:bg-zinc-800"
          >
            <RotateCw className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => onRemove(item.id)}
            aria-label={`Remove ${item.fileName}`}
            title="Remove image"
            className="p-1 rounded text-slate-400 hover:text-rose-600 hover:bg-rose-500/10"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}

let imgCardCounter = 1;

export function ImagesPdfTool() {
  const navigate = useAppStore((s) => s.navigate);
  const queuedToolPaths = useAppStore((s) => s.queuedToolPaths);
  const queuedToolPassword = useAppStore((s) => s.queuedToolPassword);
  const queuedToolSeq = useAppStore((s) => s.queuedToolSeq);
  const clearQueuedToolPaths = useAppStore((s) => s.clearQueuedToolPaths);

  const [mode, setMode] = useState<'img2pdf' | 'pdf2img'>('img2pdf');
  const { message: toastMsg, show: showToast, dismiss: dismissToast } = useToast(3200);

  // Images -> PDF state
  const [images, setImages] = useState<QueuedImageCard[]>([]);
  const imagesRef = useRef<QueuedImageCard[]>(images);
  imagesRef.current = images;
  const pdfLoadSeqRef = useRef(0);
  const [pageSize, setPageSize] = useState<'fit' | 'a4' | 'letter'>('a4');
  const [orientation, setOrientation] = useState<'auto' | 'portrait' | 'landscape'>('auto');
  const [marginPts, setMarginPts] = useState<number>(24);
  const [creatingPdf, setCreatingPdf] = useState(false);
  const [pdfOutcome, setPdfOutcome] = useState<SafeSaveOutcome | null>(null);
  const [pdfError, setPdfError] = useState<SafeSaveError | null>(null);

  // PDF -> Images state
  const [pdfDoc, setPdfDoc] = useState<PdfDocumentInfo | null>(null);
  const [pdfPassword, setPdfPassword] = useState<string | undefined>(undefined);
  const [exportFormat, setExportFormat] = useState<'png' | 'jpg' | 'webp'>('png');
  const [exportDpi, setExportDpi] = useState<150 | 300>(150);
  const [exportPageMode, setExportPageMode] = useState<'all' | 'custom'>('all');
  const [exportRangeExpr, setExportRangeExpr] = useState('');
  const [useSubfolder, setUseSubfolder] = useState(true);
  const [exportingImages, setExportingImages] = useState(false);
  const [exportProgress, setExportProgress] = useState<string | null>(null);
  const [exportResult, setExportResult] = useState<ExportPdfImagesResult | null>(null);
  const [exportError, setExportError] = useState<SafeSaveError | null>(null);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const addImages = useCallback(
    (paths: string[]) => {
      if (paths.length === 0) return;
      const existing = new Set(imagesRef.current.map((i) => i.path.toLowerCase()));
      const additions: QueuedImageCard[] = [];
      let duplicateName: string | null = null;
      let duplicateCount = 0;

      for (const p of paths) {
        if (!isImagePath(p)) continue;
        const lower = p.toLowerCase();
        const name = p.split(/[\\/]/).pop() ?? p;
        if (existing.has(lower)) {
          duplicateCount += 1;
          if (!duplicateName) duplicateName = name;
          continue;
        }
        existing.add(lower);
        additions.push({
          id: `img-${imgCardCounter++}`,
          path: p,
          fileName: name,
          rotationDegrees: 0,
        });
      }

      if (additions.length > 0) {
        const next = [...imagesRef.current, ...additions];
        imagesRef.current = next;
        setImages(next);
      }

      if (duplicateCount === 1 && duplicateName) {
        showToast(`"${duplicateName}" is already in the list.`);
      } else if (duplicateCount > 1) {
        showToast(`${duplicateCount} images are already in the list.`);
      }
      setPdfOutcome(null);
      setPdfError(null);
    },
    [showToast]
  );

  const loadPdfSource = useCallback(async (path: string, pwd?: string) => {
    const seq = ++pdfLoadSeqRef.current;
    setExportResult(null);
    setExportError(null);
    try {
      const info = await getPdfDocumentInfo(path, pwd, false);
      if (seq !== pdfLoadSeqRef.current) return;
      setPdfDoc(info);
      setPdfPassword(info.needsPassword ? undefined : pwd);
      setUseSubfolder(info.pages.length > 3);
      if (info.errorMessage && !info.needsPassword) {
        setExportError(normalizeSaveError(info.errorMessage));
      }
    } catch (err) {
      if (seq !== pdfLoadSeqRef.current) return;
      setExportError(normalizeSaveError(err));
    }
  }, []);

  // Route queued paths (images or PDF) from ToolHub / drag-and-drop
  useEffect(() => {
    if (queuedToolPaths.length === 0) return;
    const batch = [...queuedToolPaths];
    const pwd = queuedToolPassword;
    clearQueuedToolPaths();
    const imgPaths = batch.filter(isImagePath);
    const pdfPaths = batch.filter((p) => p.toLowerCase().endsWith('.pdf'));
    if (imgPaths.length > 0) {
      setMode('img2pdf');
      addImages(imgPaths);
    } else if (pdfPaths.length > 0) {
      setMode('pdf2img');
      void loadPdfSource(pdfPaths[0], pwd);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedToolSeq]);

  // Listen to export progress
  useEffect(() => {
    if (!exportingImages) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void subscribeExportImagesProgress((p) => {
      setExportProgress(`Exporting page ${p.currentPage} of ${p.totalPages}...`);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [exportingImages]);

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    setImages((prev) => {
      const oldIndex = prev.findIndex((i) => i.id === active.id);
      const newIndex = prev.findIndex((i) => i.id === over.id);
      if (oldIndex === -1 || newIndex === -1) return prev;
      return arrayMove(prev, oldIndex, newIndex);
    });
  };

  const handlePickImages = async () => {
    const picked = await pickImageFiles(true, 'Select Images to Combine');
    if (picked.length > 0) addImages(picked);
  };

  const handleCreatePdf = async () => {
    if (images.length === 0 || creatingPdf) return;
    const first = images[0].path;
    const defaultPath = await suggestOutputCopyPath(
      first.replace(/\.[^.\\/]+$/, '.pdf'),
      '_images'
    );
    const dest = await pickSavePdfDestination(defaultPath, 'Save PDF from Images');
    if (!dest) return;

    setCreatingPdf(true);
    setPdfOutcome(null);
    setPdfError(null);
    try {
      const outcome = await imagesToPdf({
        items: images.map((i) => ({
          path: i.path,
          rotationDegrees: i.rotationDegrees,
        })),
        pageSize,
        orientation,
        marginPts,
        destinationPath: dest,
      });
      setPdfOutcome(outcome);
    } catch (err) {
      setPdfError(normalizeSaveError(err));
    } finally {
      setCreatingPdf(false);
    }
  };

  const handlePickPdf = async () => {
    const picked = await pickPdfFiles(false);
    if (picked[0]) {
      await loadPdfSource(picked[0]);
    }
  };

  const handleExportImages = async () => {
    if (!pdfDoc || pdfDoc.needsPassword || exportingImages) return;
    const dir = await pickFolder('Select Output Folder for Exported Images');
    if (!dir) return;

    setExportingImages(true);
    setExportProgress('Starting export...');
    setExportResult(null);
    setExportError(null);
    try {
      const res = await exportPdfToImages({
        sourcePath: pdfDoc.path,
        password: pdfPassword ?? null,
        pageRange:
          exportPageMode === 'custom' && exportRangeExpr.trim()
            ? exportRangeExpr.trim()
            : null,
        format: exportFormat,
        dpi: exportDpi,
        outputDir: dir,
        useSubfolder,
      });
      setExportResult(res);
    } catch (err) {
      setExportError(normalizeSaveError(err));
    } finally {
      setExportingImages(false);
      setExportProgress(null);
    }
  };

  return (
    <div className="min-h-full flex flex-col">
      {/* Scrolling Header */}
      <div className="max-w-5xl w-full mx-auto px-6 pt-6 pb-4">
        <button
          type="button"
          onClick={() => navigate('hub')}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-100 mb-3"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to Tools</span>
        </button>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border border-indigo-500/20 flex items-center justify-center">
              <ImagePlus className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-zinc-100">
                Images & PDF
              </h1>
              <p className="text-xs text-slate-500 dark:text-zinc-400">
                Combine JPG, PNG, or WebP photos into a PDF, or export PDF pages as images.
              </p>
            </div>
          </div>

          <div
            role="tablist"
            aria-label="Conversion direction"
            className="inline-flex p-1 rounded-xl bg-slate-200/70 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-xs font-medium"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'img2pdf'}
              onClick={() => setMode('img2pdf')}
              className={`px-3.5 py-1.5 rounded-lg transition-colors ${
                mode === 'img2pdf'
                  ? 'bg-indigo-600 text-white shadow-2xs'
                  : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-100'
              }`}
            >
              Images → PDF
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'pdf2img'}
              onClick={() => setMode('pdf2img')}
              className={`px-3.5 py-1.5 rounded-lg transition-colors ${
                mode === 'pdf2img'
                  ? 'bg-indigo-600 text-white shadow-2xs'
                  : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-100'
              }`}
            >
              PDF → Images
            </button>
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 max-w-5xl w-full mx-auto px-6 pb-8 space-y-5">
        {mode === 'img2pdf' ? (
          <>
            {pdfOutcome && (
              <SaveSuccessBanner
                outcome={pdfOutcome}
                currentTool="images"
                onDismiss={() => setPdfOutcome(null)}
              />
            )}
            {pdfError && (
              <SaveErrorBanner
                error={pdfError}
                onDismiss={() => setPdfError(null)}
              />
            )}

            {images.length === 0 ? (
              <div
                role="button"
                tabIndex={0}
                onClick={handlePickImages}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    void handlePickImages();
                  }
                }}
                className="p-12 rounded-2xl border-2 border-dashed border-slate-300 dark:border-zinc-700 hover:border-indigo-500 bg-white dark:bg-zinc-900/60 flex flex-col items-center justify-center text-center cursor-pointer transition-colors"
              >
                <div className="w-12 h-12 rounded-xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 flex items-center justify-center mb-3">
                  <ImagePlus className="w-6 h-6" />
                </div>
                <p className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                  Select or drop images here
                </p>
                <p className="mt-1 text-xs text-slate-500 dark:text-zinc-400">
                  Supports JPG, PNG (with transparency), and WebP — drag to reorder pages.
                </p>
              </div>
            ) : (
              <>
                {/* Layout & Reorder Controls */}
                <div className="p-3.5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-3 text-xs">
                    <label className="flex items-center gap-1.5 text-slate-600 dark:text-zinc-300">
                      <span className="font-medium">Page Size:</span>
                      <select
                        value={pageSize}
                        onChange={(e) =>
                          setPageSize(e.target.value as 'fit' | 'a4' | 'letter')
                        }
                        className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-xs"
                      >
                        <option value="a4">A4</option>
                        <option value="letter">Letter</option>
                        <option value="fit">Fit to Image</option>
                      </select>
                    </label>

                    {pageSize !== 'fit' && (
                      <label className="flex items-center gap-1.5 text-slate-600 dark:text-zinc-300">
                        <span className="font-medium">Orientation:</span>
                        <select
                          value={orientation}
                          onChange={(e) =>
                            setOrientation(
                              e.target.value as 'auto' | 'portrait' | 'landscape'
                            )
                          }
                          className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-xs"
                        >
                          <option value="auto">Auto</option>
                          <option value="portrait">Portrait</option>
                          <option value="landscape">Landscape</option>
                        </select>
                      </label>
                    )}

                    <label className="flex items-center gap-1.5 text-slate-600 dark:text-zinc-300">
                      <span className="font-medium">Margins:</span>
                      <select
                        value={marginPts}
                        onChange={(e) => setMarginPts(Number(e.target.value))}
                        className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-xs"
                      >
                        <option value={0}>None</option>
                        <option value={24}>Small</option>
                        <option value={48}>Normal</option>
                      </select>
                    </label>
                  </div>

                  <div className="flex items-center gap-1.5 text-xs">
                    <button
                      type="button"
                      onClick={handlePickImages}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-500/20"
                    >
                      <FilePlus2 className="w-3.5 h-3.5" />
                      <span>Add Images</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setImages((prev) =>
                          [...prev].sort((a, b) =>
                            a.fileName.localeCompare(b.fileName, undefined, {
                              numeric: true,
                              sensitivity: 'base',
                            })
                          )
                        )
                      }
                      title="Sort A–Z"
                      className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:text-slate-900"
                    >
                      <ArrowDownAZ className="w-3.5 h-3.5" />
                      <span>A–Z</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setImages((prev) => [...prev].reverse())}
                      title="Reverse order"
                      className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:text-slate-900"
                    >
                      <ArrowUpDown className="w-3.5 h-3.5" />
                      <span>Reverse</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setImages([]);
                        setPdfOutcome(null);
                      }}
                      title="Clear all images"
                      className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-slate-100 dark:bg-zinc-800 text-slate-500 hover:text-rose-600"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Clear</span>
                    </button>
                  </div>
                </div>

                {/* Draggable Image Grid */}
                <DndContext
                  sensors={sensors}
                  collisionDetection={closestCenter}
                  onDragEnd={handleDragEnd}
                >
                  <SortableContext
                    items={images.map((i) => i.id)}
                    strategy={rectSortingStrategy}
                  >
                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3.5">
                      {images.map((item, idx) => (
                        <SortableImageCard
                          key={item.id}
                          item={item}
                          index={idx}
                          onRotate={(id) =>
                            setImages((prev) =>
                              prev.map((x) =>
                                x.id === id
                                  ? {
                                      ...x,
                                      rotationDegrees:
                                        (x.rotationDegrees + 90) % 360,
                                    }
                                  : x
                              )
                            )
                          }
                          onRemove={(id) =>
                            setImages((prev) => prev.filter((x) => x.id !== id))
                          }
                        />
                      ))}
                    </div>
                  </SortableContext>
                </DndContext>
              </>
            )}
          </>
        ) : (
          /* PDF -> Images Mode */
          <>
            {exportResult && (
              <div className="p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 min-w-0">
                  <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-emerald-800 dark:text-emerald-200">
                      Exported {exportResult.pageCount}{' '}
                      {exportResult.pageCount === 1 ? 'image' : 'images'}
                    </p>
                    <p
                      className="text-xs text-emerald-700/80 dark:text-emerald-300/80 truncate"
                      title={exportResult.outputDir}
                    >
                      {exportResult.outputDir}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => void revealInExplorer(exportResult.outputDir)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    <span>Open Folder</span>
                  </button>
                  <button
                    type="button"
                    aria-label="Dismiss export result"
                    onClick={() => setExportResult(null)}
                    className="p-1 text-emerald-700/70 hover:text-emerald-900"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )}

            {exportError && (
              <SaveErrorBanner
                error={exportError}
                onDismiss={() => setExportError(null)}
              />
            )}

            {!pdfDoc ? (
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
                className="p-12 rounded-2xl border-2 border-dashed border-slate-300 dark:border-zinc-700 hover:border-indigo-500 bg-white dark:bg-zinc-900/60 flex flex-col items-center justify-center text-center cursor-pointer transition-colors"
              >
                <div className="w-12 h-12 rounded-xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 flex items-center justify-center mb-3">
                  <FileText className="w-6 h-6" />
                </div>
                <p className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                  Select or drop a PDF to export pages as images
                </p>
                <p className="mt-1 text-xs text-slate-500 dark:text-zinc-400">
                  Export all pages or specific ranges as crisp PNG, JPG, or WebP at 150 or 300 DPI.
                </p>
              </div>
            ) : pdfDoc.needsPassword ? (
              <InlinePasswordCard
                fileName={pdfDoc.fileName}
                errorMessage={pdfDoc.errorMessage}
                onUnlock={(pwd) => void loadPdfSource(pdfDoc.path, pwd)}
                onRemove={() => {
                  setPdfDoc(null);
                  setPdfPassword(undefined);
                  setExportResult(null);
                  setExportError(null);
                }}
              />
            ) : (
              <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 space-y-5">
                <div className="flex items-center justify-between gap-3 pb-4 border-b border-slate-100 dark:border-zinc-800">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-lg bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
                      <FileText className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 dark:text-zinc-100 truncate">
                        {pdfDoc.fileName}
                      </p>
                      <p className="text-xs text-slate-500 dark:text-zinc-400">
                        {pdfDoc.pages.length} page
                        {pdfDoc.pages.length === 1 ? '' : 's'} •{' '}
                        {formatFileSize(pdfDoc.fileSizeBytes)}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handlePickPdf}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-200"
                  >
                    Switch PDF...
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                  <div className="space-y-1.5">
                    <span className="font-semibold text-slate-700 dark:text-zinc-200 block">
                      Image Format
                    </span>
                    <div className="grid grid-cols-3 gap-2">
                      {(['png', 'jpg', 'webp'] as const).map((fmt) => (
                        <button
                          key={fmt}
                          type="button"
                          onClick={() => setExportFormat(fmt)}
                          className={`py-2 rounded-lg border font-semibold uppercase transition-colors ${
                            exportFormat === fmt
                              ? 'border-indigo-500 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300'
                              : 'border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-400 hover:bg-slate-50 dark:hover:bg-zinc-800/60'
                          }`}
                        >
                          {fmt}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <span className="font-semibold text-slate-700 dark:text-zinc-200 block">
                      Resolution
                    </span>
                    <div className="grid grid-cols-2 gap-2">
                      {([
                        { dpi: 150 as const, label: '150 DPI (Standard)' },
                        { dpi: 300 as const, label: '300 DPI (High Detail)' },
                      ]).map((opt) => (
                        <button
                          key={opt.dpi}
                          type="button"
                          onClick={() => setExportDpi(opt.dpi)}
                          className={`py-2 px-2.5 rounded-lg border font-medium transition-colors ${
                            exportDpi === opt.dpi
                              ? 'border-indigo-500 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300'
                              : 'border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-400 hover:bg-slate-50 dark:hover:bg-zinc-800/60'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="space-y-2 text-xs">
                  <span className="font-semibold text-slate-700 dark:text-zinc-200 block">
                    Pages to Export
                  </span>
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="radio"
                        name="exportPageMode"
                        checked={exportPageMode === 'all'}
                        onChange={() => setExportPageMode('all')}
                        className="accent-indigo-600"
                      />
                      <span>All pages (1–{pdfDoc.pages.length})</span>
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="radio"
                        name="exportPageMode"
                        checked={exportPageMode === 'custom'}
                        onChange={() => setExportPageMode('custom')}
                        className="accent-indigo-600"
                      />
                      <span>Custom range</span>
                    </label>
                  </div>
                  {exportPageMode === 'custom' && (
                    <input
                      type="text"
                      value={exportRangeExpr}
                      onChange={(e) => setExportRangeExpr(e.target.value)}
                      placeholder={`e.g. 1-3, 5 (max ${pdfDoc.pages.length})`}
                      className="w-full max-w-sm px-3 py-2 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 text-xs focus:outline-none focus:border-indigo-500"
                    />
                  )}
                </div>

                <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={useSubfolder}
                    onChange={(e) => setUseSubfolder(e.target.checked)}
                    className="rounded accent-indigo-600"
                  />
                  <span>
                    Place images inside a dedicated{' '}
                    <code className="px-1 py-0.5 rounded bg-slate-100 dark:bg-zinc-800">
                      {pdfDoc.fileName.replace(/\.pdf$/i, '')}_images\
                    </code>{' '}
                    subfolder
                  </span>
                </label>
              </div>
            )}
          </>
        )}
      </div>

      {/* Pinned Save / Action Footer */}
      {mode === 'img2pdf' && images.length > 0 && (
        <div className="sticky bottom-0 z-20 border-t border-slate-200 dark:border-zinc-800 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-xs">
          <div className="max-w-5xl mx-auto px-6 py-3 flex items-center justify-between gap-3">
            <span className="text-xs text-slate-500 dark:text-zinc-400">
              {images.length} {images.length === 1 ? 'image' : 'images'} ready •{' '}
              {pageSize === 'fit' ? 'Fit to Image' : pageSize.toUpperCase()}
            </span>
            <button
              type="button"
              disabled={creatingPdf}
              onClick={() => void handleCreatePdf()}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white shadow-xs transition-colors"
            >
              <ImagePlus className="w-4 h-4" />
              <span>{creatingPdf ? 'Creating PDF...' : 'Create PDF...'}</span>
            </button>
          </div>
        </div>
      )}

      {mode === 'pdf2img' &&
        pdfDoc &&
        !pdfDoc.needsPassword &&
        !pdfDoc.errorMessage &&
        pdfDoc.pages.length > 0 && (
        <div className="sticky bottom-0 z-20 border-t border-slate-200 dark:border-zinc-800 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-xs">
          <div className="max-w-5xl mx-auto px-6 py-3 flex items-center justify-between gap-3">
            <span className="text-xs text-slate-500 dark:text-zinc-400">
              {exportProgress ??
                `${exportFormat.toUpperCase()} • ${exportDpi} DPI • ${
                  exportPageMode === 'all'
                    ? `${pdfDoc.pages.length} pages`
                    : exportRangeExpr.trim() || 'Custom range'
                }`}
            </span>
            <button
              type="button"
              disabled={
                exportingImages ||
                (exportPageMode === 'custom' && !exportRangeExpr.trim())
              }
              onClick={() => void handleExportImages()}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white shadow-xs transition-colors"
            >
              <FileImage className="w-4 h-4" />
              <span>
                {exportingImages ? 'Exporting...' : 'Export Images...'}
              </span>
            </button>
          </div>
        </div>
      )}

      <ToastBanner message={toastMsg} onDismiss={dismissToast} />
    </div>
  );
}
