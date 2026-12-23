import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Bold,
  CheckSquare,
  ChevronDown,
  Circle,
  Eraser,
  FilePenLine,
  FilePlus2,
  Highlighter,
  History,
  ImagePlus,
  Italic,
  LayoutPanelLeft,
  Minus,
  MousePointer,
  PenLine,
  PenTool,
  Plus,
  Redo2,
  RotateCw,
  Save,
  Square,
  Strikethrough,
  Trash2,
  Type,
  Underline,
  Undo2,
} from 'lucide-react';
import {
  clearRecoveryDraft,
  commitPdfEdits,
  getPdfDocumentInfo,
  inspectEditableOverlay,
  inspectPdfFormFields,
  loadRecoveryDraft,
  normalizeSaveError,
  pickImageFile,
  pickPdfFiles,
  pickSavePdfDestination,
  readLocalImageDataUrl,
  renderPdfPageBlobUrl,
  sampleRegionBackground,
  saveRecoveryDraft,
  suggestOutputCopyPath,
} from '../../lib/ipc';
import type {
  AddedImageOp,
  AddedTextBoxOp,
  EditorAnnotationOp,
  FormFieldUpdateOp,
  PdfDocumentInfo,
  PdfFormFieldInfo,
  RecoveryDraftEnvelope,
  SafeSaveError,
  SafeSaveOutcome,
} from '../../lib/types';
import { useAppStore } from '../../stores/appStore';
import { SignatureModal } from './SignatureModal';
import {
  InlinePasswordCard,
  ReplaceOriginalConfirmModal,
  SaveErrorBanner,
  SaveSuccessBanner,
} from './ToolCommon';

// ============================================================================
// Editor State & Undo/Redo Snapshot Types
// ============================================================================

type EditorPrimaryMode = 'select' | 'addText' | 'coverText' | 'markup';

type MarkupSubTool =
  | 'highlight'
  | 'underline'
  | 'strikeout'
  | 'pen'
  | 'rectangle'
  | 'ellipse'
  | 'line'
  | 'arrow';

interface AddedTextItem extends AddedTextBoxOp {
  id: string;
}

interface AddedImageItem extends AddedImageOp {
  id: string;
  isSignature: boolean;
}

type AnnotationItem = EditorAnnotationOp & {
  id: string;
};

interface EditorSnapshot {
  addedTexts: AddedTextItem[];
  addedImages: AddedImageItem[];
  annotations: AnnotationItem[];
  /** Keyed by `widgetId` (`p{page}_a{annot}`) */
  formValues: Record<string, { textValue: string; checked: boolean }>;
}

const EMPTY_SNAPSHOT: EditorSnapshot = {
  addedTexts: [],
  addedImages: [],
  annotations: [],
  formValues: {},
};

const MAX_HISTORY_STEPS = 60;

const COLOR_PRESETS = [
  '#0F172A',
  '#1D4ED8',
  '#047857',
  '#DC2626',
  '#D97706',
  '#FACC15',
  '#7C3AED',
];

const FONT_FAMILIES = [
  { value: 'sans', label: 'Sans-serif' },
  { value: 'calibri', label: 'Modern Sans' },
  { value: 'serif', label: 'Serif' },
  { value: 'mono', label: 'Monospace' },
];

interface MarkupToolOption {
  id: MarkupSubTool;
  label: string;
  icon: typeof Highlighter;
}

const MARKUP_GROUPS: { label: string; items: MarkupToolOption[] }[] = [
  {
    label: 'Text Markup',
    items: [
      { id: 'highlight', label: 'Highlight', icon: Highlighter },
      { id: 'underline', label: 'Underline', icon: Underline },
      { id: 'strikeout', label: 'Strikethrough', icon: Strikethrough },
    ],
  },
  {
    label: 'Draw & Shapes',
    items: [
      { id: 'pen', label: 'Pen', icon: PenLine },
      { id: 'rectangle', label: 'Box', icon: Square },
      { id: 'ellipse', label: 'Circle', icon: Circle },
      { id: 'line', label: 'Line', icon: Minus },
      { id: 'arrow', label: 'Arrow', icon: ArrowUpRight },
    ],
  },
];

const ALL_MARKUP_TOOLS: MarkupToolOption[] = MARKUP_GROUPS.flatMap(
  (g) => g.items
);

function getInkBounds(points: [number, number][]): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

type ResizeCorner = 'nw' | 'ne' | 'sw' | 'se';

function computeCornerResize(
  corner: ResizeCorner,
  origLeft: number,
  origTop: number,
  origWidth: number,
  origHeight: number,
  dx: number,
  dy: number,
  minW: number,
  minH: number,
  lockAspect: boolean
): { left: number; top: number; width: number; height: number } {
  const origRight = origLeft + origWidth;
  const origBottom = origTop + origHeight;
  const moveLeft = corner === 'nw' || corner === 'sw';
  const moveTop = corner === 'nw' || corner === 'ne';

  let left = moveLeft
    ? Math.max(0, Math.min(origRight - minW, origLeft + dx))
    : origLeft;
  const right = moveLeft
    ? origRight
    : Math.max(origLeft + minW, Math.min(1, origRight + dx));
  let top = moveTop
    ? Math.max(0, Math.min(origBottom - minH, origTop + dy))
    : origTop;
  const bottom = moveTop
    ? origBottom
    : Math.max(origTop + minH, Math.min(1, origBottom + dy));

  let width = right - left;
  let height = bottom - top;

  if (lockAspect && origWidth > 0.0001 && origHeight > 0.0001) {
    const ratio = origHeight / origWidth;
    const maxAvailHeight = moveTop ? origBottom : 1 - origTop;
    const maxAvailWidth = moveLeft ? origRight : 1 - origLeft;

    let targetH = width * ratio;
    if (targetH > maxAvailHeight) {
      targetH = maxAvailHeight;
      width = Math.max(minW, Math.min(maxAvailWidth, targetH / ratio));
    }
    if (targetH < minH) {
      targetH = minH;
      width = Math.max(minW, Math.min(maxAvailWidth, targetH / ratio));
    }
    height = targetH;

    if (moveLeft) {
      left = origRight - width;
    }
    if (moveTop) {
      top = origBottom - height;
    }
  }

  return { left, top, width, height };
}

const RESIZE_CORNERS: { id: ResizeCorner; pos: string; cursor: string }[] = [
  { id: 'nw', pos: '-top-1.5 -left-1.5', cursor: 'cursor-nwse-resize' },
  { id: 'ne', pos: '-top-1.5 -right-1.5', cursor: 'cursor-nesw-resize' },
  { id: 'sw', pos: '-bottom-1.5 -left-1.5', cursor: 'cursor-nesw-resize' },
  { id: 'se', pos: '-bottom-1.5 -right-1.5', cursor: 'cursor-nwse-resize' },
];

function CornerResizeHandles({
  onStartResize,
  small = false,
}: {
  onStartResize: (e: React.PointerEvent, corner: ResizeCorner) => void;
  small?: boolean;
}) {
  const sizeClass = small ? 'w-3 h-3' : 'w-3.5 h-3.5';
  return (
    <>
      {RESIZE_CORNERS.map((c) => (
        <div
          key={c.id}
          onPointerDown={(e) => onStartResize(e, c.id)}
          title="Drag to resize"
          className={`pointer-events-auto absolute ${c.pos} ${sizeClass} rounded-full bg-rose-600 border-2 border-white shadow ${c.cursor}`}
        />
      ))}
    </>
  );
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function measureImageDimensions(
  dataUrl: string
): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const img = new window.Image();
    img.onload = () => {
      resolve({
        width: Math.max(1, img.naturalWidth),
        height: Math.max(1, img.naturalHeight),
      });
    };
    img.onerror = () => resolve({ width: 300, height: 120 });
    img.src = dataUrl;
  });
}

function rotateDataUrl90Cw(dataUrl: string): Promise<string> {
  return new Promise((resolve) => {
    const img = new window.Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = Math.max(1, img.naturalHeight);
      c.height = Math.max(1, img.naturalWidth);
      const ctx = c.getContext('2d');
      if (!ctx) {
        resolve(dataUrl);
        return;
      }
      ctx.translate(c.width, 0);
      ctx.rotate(Math.PI / 2);
      ctx.drawImage(img, 0, 0);
      resolve(c.toDataURL('image/png'));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

function isSnapshotChanged(
  snap: EditorSnapshot,
  baseline: EditorSnapshot
): boolean {
  return JSON.stringify(snap) !== JSON.stringify(baseline);
}

// ============================================================================
// Sidebar Page Thumbnail Button
// ============================================================================

function EditorThumbButton({
  docPath,
  password,
  pageIndex,
  active,
  editBadgeCount,
  onClick,
}: {
  docPath: string;
  password?: string;
  pageIndex: number;
  active: boolean;
  editBadgeCount: number;
  onClick: () => void;
}) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let created: string | null = null;
    renderPdfPageBlobUrl(docPath, pageIndex, 160, password)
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
  }, [docPath, pageIndex, password]);

  return (
    <button
      type="button"
      onClick={onClick}
      className={`relative w-full p-2 rounded-xl flex flex-col items-center gap-1 transition-colors ${
        active
          ? 'bg-rose-500/15 ring-1 ring-rose-500'
          : 'hover:bg-slate-200/70 dark:hover:bg-zinc-800/80'
      }`}
    >
      <div className="w-24 aspect-[1/1.38] bg-white rounded-md border border-slate-200 dark:border-zinc-700 overflow-hidden flex items-center justify-center shadow-2xs">
        {url ? (
          <img
            src={url}
            alt={`Page ${pageIndex + 1}`}
            draggable={false}
            className="max-w-full max-h-full object-contain"
          />
        ) : (
          <span className="text-[10px] text-slate-400">p.{pageIndex + 1}</span>
        )}
      </div>
      <div className="flex items-center gap-1.5">
        <span
          className={`text-[11px] font-medium ${
            active
              ? 'text-rose-600 dark:text-rose-400'
              : 'text-slate-500 dark:text-zinc-400'
          }`}
        >
          {pageIndex + 1}
        </span>
        {editBadgeCount > 0 && (
          <span className="px-1.5 py-0.2 rounded-full text-[9px] font-semibold bg-rose-600 text-white">
            {editBadgeCount}
          </span>
        )}
      </div>
    </button>
  );
}

// ============================================================================
// Main EditTool Component
// ============================================================================

export function EditTool() {
  const queuedToolPaths = useAppStore((s) => s.queuedToolPaths);
  const queuedToolPassword = useAppStore((s) => s.queuedToolPassword);
  const navigate = useAppStore((s) => s.navigate);
  const openTool = useAppStore((s) => s.openTool);

  const sourcePath = queuedToolPaths[0] ?? null;

  // Document & security state
  const [docInfo, setDocInfo] = useState<PdfDocumentInfo | null>(null);
  const [passwordMemory, setPasswordMemory] = useState<string | undefined>(
    () => queuedToolPassword
  );
  const [loadingDoc, setLoadingDoc] = useState(false);

  // Sync handoff password whenever sourcePath changes
  const prevSourcePathRef = useRef<string | null>(sourcePath);
  if (prevSourcePathRef.current !== sourcePath) {
    prevSourcePathRef.current = sourcePath;
    if (passwordMemory !== queuedToolPassword) {
      setPasswordMemory(queuedToolPassword);
    }
  }

  // Page view & rendering state
  const [activePage, setActivePage] = useState(0);
  const [zoom, setZoom] = useState(1.15);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [pageBitmapUrl, setPageBitmapUrl] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Form field inspection cache
  const [formFields, setFormFields] = useState<PdfFormFieldInfo[]>([]);
  const [initialFormMap, setInitialFormMap] = useState<
    Record<string, { textValue: string; checked: boolean }>
  >({});
  const [flattenForms, setFlattenForms] = useState(false);

  // Primary tool mode & styling defaults
  const [mode, setMode] = useState<EditorPrimaryMode>('select');
  const [markupTool, setMarkupTool] = useState<MarkupSubTool>('highlight');
  const [markupMenuOpen, setMarkupMenuOpen] = useState(false);
  const markupMenuRef = useRef<HTMLDivElement | null>(null);
  const [activeColor, setActiveColor] = useState('#0F172A');
  const [markupColor, setMarkupColor] = useState('#FACC15');
  const [strokeWidthPts, setStrokeWidthPts] = useState(2.2);
  const [defaultFontFamily, setDefaultFontFamily] = useState('sans');
  const [defaultFontSize, setDefaultFontSize] = useState(12);

  // Selection & modals
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [sigModalOpen, setSigModalOpen] = useState(false);
  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);

  // Undo / Redo snapshot stack & loaded document baseline (single atomic state for React StrictMode safety)
  const [initialSnapshot, setInitialSnapshot] =
    useState<EditorSnapshot>(EMPTY_SNAPSHOT);
  const [history, setHistory] = useState<{
    past: EditorSnapshot[];
    present: EditorSnapshot;
    future: EditorSnapshot[];
  }>({
    past: [],
    present: EMPTY_SNAPSHOT,
    future: [],
  });
  const { past, present, future } = history;
  const canvasScrollRef = useRef<HTMLDivElement | null>(null);

  // Crash recovery banner
  const [pendingRecovery, setPendingRecovery] =
    useState<RecoveryDraftEnvelope | null>(null);

  // Save outcome & errors
  const [saving, setSaving] = useState(false);
  const [saveOutcome, setSaveOutcome] = useState<SafeSaveOutcome | null>(null);
  const [saveError, setSaveError] = useState<SafeSaveError | null>(null);

  // Interactive gesture tracking (drawing / dragging / resizing on page overlay)
  const pageSurfaceRef = useRef<HTMLDivElement | null>(null);
  const [draftDragBox, setDraftDragBox] = useState<{
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  } | null>(null);
  const [draftInkPoints, setDraftInkPoints] = useState<[number, number][] | null>(
    null
  );
  const itemGestureRef = useRef<{
    kind: 'move' | 'resize' | 'shapeStart' | 'shapeEnd';
    corner?: ResizeCorner;
    targetType:
      | 'text'
      | 'image'
      | 'textMarkup'
      | 'shape'
      | 'freehandInk';
    itemId: string;
    startClientX: number;
    startClientY: number;
    origLeft: number;
    origTop: number;
    origWidth: number;
    origHeight: number;
    origStartX?: number;
    origStartY?: number;
    origEndX?: number;
    origEndY?: number;
    origPoints?: [number, number][];
    pushedUndo: boolean;
    preGestureSnapshot: EditorSnapshot;
  } | null>(null);

  // Close Markup dropdown on outside click or Escape
  useEffect(() => {
    if (!markupMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        markupMenuRef.current &&
        !markupMenuRef.current.contains(e.target as Node)
      ) {
        setMarkupMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMarkupMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [markupMenuOpen]);

  // Commit a discrete state transition onto the Undo stack
  const lastCoalesceRef = useRef<{ key: string; at: number } | null>(null);

  const commitSnapshot = useCallback(
    (updater: (prev: EditorSnapshot) => EditorSnapshot) => {
      lastCoalesceRef.current = null;
      setHistory((h) => ({
        past: [...h.past.slice(-(MAX_HISTORY_STEPS - 1)), h.present],
        present: updater(h.present),
        future: [],
      }));
    },
    []
  );

  // Coalesce rapid keystrokes in the same input field into a single Undo checkpoint
  const commitCoalescedSnapshot = useCallback(
    (groupKey: string, updater: (prev: EditorSnapshot) => EditorSnapshot) => {
      const now = performance.now();
      const shouldCoalesce =
        lastCoalesceRef.current !== null &&
        lastCoalesceRef.current.key === groupKey &&
        now - lastCoalesceRef.current.at < 950;
      lastCoalesceRef.current = { key: groupKey, at: now };

      setHistory((h) => ({
        past: shouldCoalesce
          ? h.past
          : [...h.past.slice(-(MAX_HISTORY_STEPS - 1)), h.present],
        present: updater(h.present),
        future: [],
      }));
    },
    []
  );

  const handleUndo = useCallback(() => {
    setHistory((h) => {
      if (h.past.length === 0) return h;
      const previous = h.past[h.past.length - 1];
      return {
        past: h.past.slice(0, -1),
        present: previous,
        future: [h.present, ...h.future],
      };
    });
  }, []);

  const handleRedo = useCallback(() => {
    setHistory((h) => {
      if (h.future.length === 0) return h;
      const next = h.future[0];
      return {
        past: [...h.past.slice(-(MAX_HISTORY_STEPS - 1)), h.present],
        present: next,
        future: h.future.slice(1),
      };
    });
  }, []);

  // Bind non-passive wheel listener so Ctrl+Wheel zooms only the editor canvas, not WebView2 chrome
  useEffect(() => {
    const el = canvasScrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        setZoom((z) =>
          Math.max(
            0.55,
            Math.min(
              2.6,
              Number((z + (e.deltaY < 0 ? 0.12 : -0.12)).toFixed(2))
            )
          )
        );
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [sourcePath]);

  // Clear in-progress drag/ink gestures if window loses focus or pointer capture is cancelled
  const cancelActivePointerGesture = useCallback(() => {
    itemGestureRef.current = null;
    setDraftDragBox(null);
    setDraftInkPoints(null);
  }, []);

  useEffect(() => {
    window.addEventListener('blur', cancelActivePointerGesture);
    return () => window.removeEventListener('blur', cancelActivePointerGesture);
  }, [cancelActivePointerGesture]);

  // Load PDF metadata, form fields, and check for crash-recovery draft when sourcePath changes
  useEffect(() => {
    if (!sourcePath) {
      setDocInfo(null);
      setFormFields([]);
      setInitialSnapshot(EMPTY_SNAPSHOT);
      setHistory({ past: [], present: EMPTY_SNAPSHOT, future: [] });
      setPendingRecovery(null);
      return;
    }

    let cancelled = false;
    setLoadingDoc(true);
    setSaveError(null);

    (async () => {
      try {
        const info = await getPdfDocumentInfo(sourcePath, passwordMemory);
        if (cancelled) return;
        setDocInfo(info);
        setActivePage((prev) =>
          info.pages.length > 0 ? Math.min(prev, info.pages.length - 1) : 0
        );

        if (!info.needsPassword && !info.errorMessage) {
          const [fields, overlay] = await Promise.all([
            inspectPdfFormFields(sourcePath, passwordMemory),
            !info.isEncrypted
              ? inspectEditableOverlay(sourcePath)
              : Promise.resolve({
                  addedTexts: [],
                  addedImages: [],
                  annotations: [],
                }),
          ]);
          if (cancelled) return;
          setFormFields(fields);

          const initMap: Record<string, { textValue: string; checked: boolean }> =
            {};
          for (const f of fields) {
            initMap[f.widgetId] = {
              textValue: f.textValue,
              checked: f.checked,
            };
          }
          setInitialFormMap(initMap);

          const hydratedSnapshot: EditorSnapshot = {
            addedTexts: overlay.addedTexts.map((t) => ({
              ...t,
              id: makeId('txt'),
            })),
            addedImages: overlay.addedImages.map((img) => ({
              ...img,
              id: makeId(img.isSignature ? 'sig' : 'img'),
              isSignature: Boolean(img.isSignature),
            })),
            annotations: overlay.annotations.map((ann) => ({
              ...ann,
              id: makeId('ann'),
            })),
            formValues: initMap,
          };

          setSelectedItemId(null);
          setInitialSnapshot(hydratedSnapshot);
          setHistory({ past: [], present: hydratedSnapshot, future: [] });
          setMode('select');

          // Check crash-recovery draft (never stored for encrypted PDFs)
          if (!info.isEncrypted) {
            const draft = await loadRecoveryDraft(sourcePath);
            if (!cancelled && draft) {
              setPendingRecovery(draft);
            }
          }
        }
      } catch (err) {
        if (!cancelled) {
          setSaveError(normalizeSaveError(err));
        }
      } finally {
        if (!cancelled) {
          setLoadingDoc(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [sourcePath, passwordMemory, reloadNonce]);

  // Compute display dimensions of active page
  const activePageMeta = docInfo?.pages[activePage] ?? {
    pageIndex: activePage,
    widthPts: 595,
    heightPts: 842,
  };
  const displayWidthPx = Math.round(activePageMeta.widthPts * zoom);
  const displayHeightPx = Math.round(activePageMeta.heightPts * zoom);

  // Render crisp high-DPI bitmap of active page
  useEffect(() => {
    if (
      !sourcePath ||
      !docInfo ||
      docInfo.needsPassword ||
      docInfo.errorMessage ||
      docInfo.pages.length === 0
    ) {
      return;
    }

    let cancelled = false;
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const targetPhysWidth = Math.min(
      2800,
      Math.max(320, Math.round(displayWidthPx * dpr))
    );

    const timer = setTimeout(() => {
      renderPdfPageBlobUrl(
        sourcePath,
        activePage,
        targetPhysWidth,
        passwordMemory,
        true
      )
        .then((u) => {
          if (cancelled) {
            URL.revokeObjectURL(u);
            return;
          }
          setPageBitmapUrl((prev) => {
            if (prev) URL.revokeObjectURL(prev);
            return u;
          });
        })
        .catch(() => {});
    }, 60);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    sourcePath,
    docInfo,
    activePage,
    displayWidthPx,
    passwordMemory,
    reloadNonce,
  ]);

  // Cleanup bitmap blob URL on unmount
  useEffect(() => {
    return () => {
      setPageBitmapUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
    };
  }, []);

  const hasUnsavedChanges = useMemo(
    () => isSnapshotChanged(present, initialSnapshot),
    [present, initialSnapshot]
  );

  // Debounced crash-recovery auto-save (skipped automatically for encrypted PDFs)
  useEffect(() => {
    if (!sourcePath || !docInfo || docInfo.needsPassword || docInfo.isEncrypted) {
      return;
    }
    const timer = setTimeout(() => {
      if (hasUnsavedChanges) {
        void saveRecoveryDraft(
          sourcePath,
          docInfo.isEncrypted,
          JSON.stringify(present)
        );
      }
    }, 900);
    return () => clearTimeout(timer);
  }, [sourcePath, docInfo, present, hasUnsavedChanges]);

  // Global keyboard shortcuts: Ctrl+S (Save Copy), Ctrl+Z (Undo), Ctrl+Y / Ctrl+Shift+Z (Redo), Delete selected item
  const saveAsCopyRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inEditableField =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveAsCopyRef.current();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !inEditableField) {
        if (e.key.toLowerCase() === 'z' && !e.shiftKey) {
          e.preventDefault();
          handleUndo();
          return;
        }
        if (
          e.key.toLowerCase() === 'y' ||
          (e.key.toLowerCase() === 'z' && e.shiftKey)
        ) {
          e.preventDefault();
          handleRedo();
          return;
        }
      }

      if (
        (e.key === 'Delete' || e.key === 'Backspace') &&
        !inEditableField &&
        selectedItemId
      ) {
        e.preventDefault();
        const idToDelete = selectedItemId;
        setSelectedItemId(null);
        commitSnapshot((prev) => ({
          ...prev,
          addedTexts: prev.addedTexts.filter((t) => t.id !== idToDelete),
          addedImages: prev.addedImages.filter((i) => i.id !== idToDelete),
          annotations: prev.annotations.filter((a) => a.id !== idToDelete),
        }));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo, selectedItemId, commitSnapshot]);

  // Per-page edit counts for thumbnail badges
  const pageEditCounts = useMemo(() => {
    const counts: Record<number, number> = {};
    const bump = (p: number) => {
      counts[p] = (counts[p] ?? 0) + 1;
    };
    for (const t of present.addedTexts) bump(t.pageIndex);
    for (const img of present.addedImages) bump(img.pageIndex);
    for (const ann of present.annotations) bump(ann.pageIndex);
    for (const f of formFields) {
      const cur = present.formValues[f.widgetId];
      const base = initialFormMap[f.widgetId];
      if (
        cur &&
        base &&
        (cur.textValue !== base.textValue || cur.checked !== base.checked)
      ) {
        bump(f.pageIndex);
      }
    }
    return counts;
  }, [present, formFields, initialFormMap]);

  // Restore or discard crash-recovery draft
  const handleRestoreRecoveryDraft = () => {
    if (!pendingRecovery) return;
    try {
      const parsed = JSON.parse(pendingRecovery.draftJson) as EditorSnapshot;
      commitSnapshot(() => ({
        addedTexts: parsed.addedTexts ?? [],
        addedImages: parsed.addedImages ?? [],
        annotations: parsed.annotations ?? [],
        formValues: {
          ...initialFormMap,
          ...(parsed.formValues ?? {}),
        },
      }));
    } catch {
      // Ignore malformed draft
    }
    setPendingRecovery(null);
  };

  const handleDiscardRecoveryDraft = async () => {
    setPendingRecovery(null);
    if (sourcePath) {
      await clearRecoveryDraft(sourcePath);
    }
  };

  // Convert client pointer event to normalized `[0..1]` page coordinates
  const getNormalizedPoint = (
    clientX: number,
    clientY: number
  ): { x: number; y: number } | null => {
    const el = pageSurfaceRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return null;
    return {
      x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
    };
  };

  // Surface pointer handlers for creating new text boxes, cover-and-text masks, shapes, highlights, and ink
  const handleSurfacePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // Only act on direct clicks on the page surface background (not child controls)
    if (e.target !== e.currentTarget) return;

    setSelectedItemId(null);

    const pt = getNormalizedPoint(e.clientX, e.clientY);
    if (!pt) return;

    if (mode === 'select') {
      return;
    }

    e.currentTarget.setPointerCapture(e.pointerId);

    if (mode === 'markup' && markupTool === 'pen') {
      setDraftInkPoints([[pt.x, pt.y]]);
      return;
    }

    setDraftDragBox({
      startX: pt.x,
      startY: pt.y,
      curX: pt.x,
      curY: pt.y,
    });
  };

  const handleSurfacePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    // Active move/resize gesture on an existing object
    if (itemGestureRef.current) {
      const g = itemGestureRef.current;
      const el = pageSurfaceRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const dx = (e.clientX - g.startClientX) / Math.max(1, rect.width);
      const dy = (e.clientY - g.startClientY) / Math.max(1, rect.height);

      if (Math.abs(dx) < 0.0015 && Math.abs(dy) < 0.0015 && !g.pushedUndo) {
        return;
      }

      const shouldPushUndo = !g.pushedUndo;
      if (shouldPushUndo) {
        g.pushedUndo = true;
      }

      setHistory((h) => {
        const prev = h.present;
        const nextPresent: EditorSnapshot = (() => {
          if (g.targetType === 'shape') {
            const sx = g.origStartX ?? 0;
            const sy = g.origStartY ?? 0;
            const ex = g.origEndX ?? 0;
            const ey = g.origEndY ?? 0;
            return {
              ...prev,
              annotations: prev.annotations.map((ann) => {
                if (ann.id !== g.itemId || ann.kind !== 'shape') return ann;
                if (g.kind === 'move') {
                  const minX = Math.min(sx, ex);
                  const maxX = Math.max(sx, ex);
                  const minY = Math.min(sy, ey);
                  const maxY = Math.max(sy, ey);
                  const cdx = Math.max(-minX, Math.min(1 - maxX, dx));
                const cdy = Math.max(-minY, Math.min(1 - maxY, dy));
                return {
                  ...ann,
                  startX: sx + cdx,
                  startY: sy + cdy,
                  endX: ex + cdx,
                  endY: ey + cdy,
                };
              }
              if (g.kind === 'shapeStart') {
                return {
                  ...ann,
                  startX: Math.max(0, Math.min(1, sx + dx)),
                  startY: Math.max(0, Math.min(1, sy + dy)),
                };
              }
              if (g.kind === 'shapeEnd') {
                return {
                  ...ann,
                  endX: Math.max(0, Math.min(1, ex + dx)),
                  endY: Math.max(0, Math.min(1, ey + dy)),
                };
              }
              if (g.kind === 'resize') {
                const resized = computeCornerResize(
                  g.corner ?? 'se',
                  g.origLeft,
                  g.origTop,
                  g.origWidth,
                  g.origHeight,
                  dx,
                  dy,
                  0.015,
                  0.015,
                  false
                );
                return {
                  ...ann,
                  startX: resized.left,
                  startY: resized.top,
                  endX: resized.left + resized.width,
                  endY: resized.top + resized.height,
                };
              }
              return ann;
            }),
          };
        }

        if (g.targetType === 'freehandInk' && g.origPoints) {
          const { minX, minY, maxX, maxY } = getInkBounds(g.origPoints);
          const cdx = Math.max(-minX, Math.min(1 - maxX, dx));
          const cdy = Math.max(-minY, Math.min(1 - maxY, dy));
          return {
            ...prev,
            annotations: prev.annotations.map((ann) =>
              ann.id === g.itemId && ann.kind === 'freehandInk'
                ? {
                    ...ann,
                    points: g.origPoints!.map(([px, py]) => [
                      px + cdx,
                      py + cdy,
                    ]),
                  }
                : ann
            ),
          };
        }

        const minW = g.targetType === 'textMarkup' ? 0.015 : 0.03;
        const minH = g.targetType === 'textMarkup' ? 0.01 : 0.02;
        const box =
          g.kind === 'resize'
            ? computeCornerResize(
                g.corner ?? 'se',
                g.origLeft,
                g.origTop,
                g.origWidth,
                g.origHeight,
                dx,
                dy,
                minW,
                minH,
                g.targetType === 'image' && !e.shiftKey
              )
            : {
                left: Math.max(0, Math.min(1 - g.origWidth, g.origLeft + dx)),
                top: Math.max(0, Math.min(1 - g.origHeight, g.origTop + dy)),
                width: g.origWidth,
                height: g.origHeight,
              };
        const {
          left: nextLeft,
          top: nextTop,
          width: nextWidth,
          height: nextHeight,
        } = box;

        if (g.targetType === 'text') {
          return {
            ...prev,
            addedTexts: prev.addedTexts.map((t) =>
              t.id === g.itemId
                ? {
                    ...t,
                    left: nextLeft,
                    top: nextTop,
                    width: nextWidth,
                    height: nextHeight,
                  }
                : t
            ),
          };
        }
        if (g.targetType === 'image') {
          return {
            ...prev,
            addedImages: prev.addedImages.map((img) =>
              img.id === g.itemId
                ? {
                    ...img,
                    left: nextLeft,
                    top: nextTop,
                    width: nextWidth,
                    height: nextHeight,
                  }
                : img
            ),
          };
        }
        return {
          ...prev,
          annotations: prev.annotations.map((ann) => {
            if (ann.id !== g.itemId) return ann;
            if (ann.kind === 'textMarkup') {
              return {
                ...ann,
                left: nextLeft,
                top: nextTop,
                width: nextWidth,
                height: nextHeight,
              };
            }
            return ann;
          }),
        };
        })();

        return {
          past: shouldPushUndo
            ? [...h.past.slice(-(MAX_HISTORY_STEPS - 1)), g.preGestureSnapshot]
            : h.past,
          present: nextPresent,
          future: shouldPushUndo ? [] : h.future,
        };
      });
      return;
    }

    const pt = getNormalizedPoint(e.clientX, e.clientY);
    if (!pt) return;

    if (draftInkPoints) {
      setDraftInkPoints((prev) => (prev ? [...prev, [pt.x, pt.y]] : null));
      return;
    }

    if (draftDragBox) {
      setDraftDragBox((prev) =>
        prev ? { ...prev, curX: pt.x, curY: pt.y } : null
      );
    }
  };

  const handleSurfacePointerUp = async () => {
    if (itemGestureRef.current) {
      itemGestureRef.current = null;
      return;
    }

    if (draftInkPoints) {
      const pts = draftInkPoints;
      setDraftInkPoints(null);
      if (pts.length >= 2) {
        const id = makeId('ink');
        commitSnapshot((prev) => ({
          ...prev,
          annotations: [
            ...prev.annotations,
            {
              id,
              kind: 'freehandInk',
              pageIndex: activePage,
              points: pts,
              colorHex: markupColor,
              strokeWidthPts,
            },
          ],
        }));
      }
      return;
    }

    if (!draftDragBox) return;
    const box = draftDragBox;
    setDraftDragBox(null);

    const left = Math.min(box.startX, box.curX);
    const top = Math.min(box.startY, box.curY);
    const rawW = Math.abs(box.curX - box.startX);
    const rawH = Math.abs(box.curY - box.startY);

    if (mode === 'addText') {
      const width = rawW < 0.03 ? Math.min(0.32, 1 - left) : rawW;
      const height = rawH < 0.02 ? Math.min(0.055, 1 - top) : rawH;
      const id = makeId('txt');
      commitSnapshot((prev) => ({
        ...prev,
        addedTexts: [
          ...prev.addedTexts,
          {
            id,
            pageIndex: activePage,
            left,
            top,
            width,
            height,
            text: 'New text',
            fontFamily: defaultFontFamily,
            fontSizePts: defaultFontSize,
            colorHex: activeColor,
            bold: false,
            italic: false,
            coverBackgroundHex: null,
          },
        ],
      }));
      setSelectedItemId(id);
      setMode('select');
      return;
    }

    if (mode === 'coverText') {
      const width = rawW < 0.02 ? Math.min(0.28, 1 - left) : rawW;
      const height = rawH < 0.015 ? Math.min(0.045, 1 - top) : rawH;
      let sampledBg = '#FFFFFF';
      if (sourcePath) {
        try {
          sampledBg = await sampleRegionBackground(
            sourcePath,
            activePage,
            { left, top, width, height },
            passwordMemory
          );
        } catch {
          sampledBg = '#FFFFFF';
        }
      }
      const id = makeId('cover');
      commitSnapshot((prev) => ({
        ...prev,
        addedTexts: [
          ...prev.addedTexts,
          {
            id,
            pageIndex: activePage,
            left,
            top,
            width,
            height,
            text: '',
            fontFamily: defaultFontFamily,
            fontSizePts: defaultFontSize,
            colorHex: activeColor,
            bold: false,
            italic: false,
            coverBackgroundHex: sampledBg,
          },
        ],
      }));
      setSelectedItemId(id);
      setMode('select');
      return;
    }

    if (mode === 'markup') {
      if (
        markupTool === 'highlight' ||
        markupTool === 'underline' ||
        markupTool === 'strikeout'
      ) {
        if (rawW < 0.008 && rawH < 0.008) return;
        const id = makeId('mk');
        commitSnapshot((prev) => ({
          ...prev,
          annotations: [
            ...prev.annotations,
            {
              id,
              kind: 'textMarkup',
              pageIndex: activePage,
              markupType: markupTool,
              left,
              top,
              width: Math.max(0.015, rawW),
              height: Math.max(0.014, rawH),
              colorHex: markupColor,
            },
          ],
        }));
        setSelectedItemId(id);
        return;
      }

      if (
        markupTool === 'rectangle' ||
        markupTool === 'ellipse' ||
        markupTool === 'line' ||
        markupTool === 'arrow'
      ) {
        if (rawW < 0.008 && rawH < 0.008) return;
        const id = makeId('shp');
        commitSnapshot((prev) => ({
          ...prev,
          annotations: [
            ...prev.annotations,
            {
              id,
              kind: 'shape',
              pageIndex: activePage,
              shapeType: markupTool,
              startX: box.startX,
              startY: box.startY,
              endX: box.curX,
              endY: box.curY,
              strokeColorHex: markupColor,
              fillColorHex: null,
              strokeWidthPts,
            },
          ],
        }));
        setSelectedItemId(id);
      }
    }
  };

  // Start move or corner-resize gesture on a box overlay item
  const beginItemGesture = (
    e: React.PointerEvent,
    kind: 'move' | 'resize',
    targetType: 'text' | 'image' | 'textMarkup',
    itemId: string,
    origLeft: number,
    origTop: number,
    origWidth: number,
    origHeight: number,
    corner?: ResizeCorner
  ) => {
    e.stopPropagation();
    setSelectedItemId(itemId);
    pageSurfaceRef.current?.setPointerCapture(e.pointerId);
    itemGestureRef.current = {
      kind,
      corner,
      targetType,
      itemId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origLeft,
      origTop,
      origWidth,
      origHeight,
      pushedUndo: false,
      preGestureSnapshot: present,
    };
  };

  // Start move or endpoint/corner resize gesture on a vector shape
  const beginShapeGesture = (
    e: React.PointerEvent,
    kind: 'move' | 'resize' | 'shapeStart' | 'shapeEnd',
    itemId: string,
    origStartX: number,
    origStartY: number,
    origEndX: number,
    origEndY: number,
    corner?: ResizeCorner
  ) => {
    e.stopPropagation();
    setSelectedItemId(itemId);
    pageSurfaceRef.current?.setPointerCapture(e.pointerId);
    const minX = Math.min(origStartX, origEndX);
    const minY = Math.min(origStartY, origEndY);
    itemGestureRef.current = {
      kind,
      corner,
      targetType: 'shape',
      itemId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origLeft: minX,
      origTop: minY,
      origWidth: Math.abs(origEndX - origStartX),
      origHeight: Math.abs(origEndY - origStartY),
      origStartX,
      origStartY,
      origEndX,
      origEndY,
      pushedUndo: false,
      preGestureSnapshot: present,
    };
  };

  // Start move gesture on a freehand ink stroke
  const beginInkGesture = (
    e: React.PointerEvent,
    itemId: string,
    origPoints: [number, number][]
  ) => {
    e.stopPropagation();
    setSelectedItemId(itemId);
    pageSurfaceRef.current?.setPointerCapture(e.pointerId);
    itemGestureRef.current = {
      kind: 'move',
      targetType: 'freehandInk',
      itemId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origLeft: 0,
      origTop: 0,
      origWidth: 0,
      origHeight: 0,
      origPoints: origPoints.map(([x, y]) => [x, y]),
      pushedUndo: false,
      preGestureSnapshot: present,
    };
  };

  // Insert signature PNG data URL onto current page with exact natural aspect ratio
  const handlePlaceSignature = async (pngDataUrl: string) => {
    setSigModalOpen(false);
    const dims = await measureImageDimensions(pngDataUrl);
    const pageW = Math.max(1, activePageMeta.widthPts);
    const pageH = Math.max(1, activePageMeta.heightPts);
    const targetWidthNorm = 0.24;
    const widthPts = targetWidthNorm * pageW;
    const heightPts = widthPts * (dims.height / dims.width);
    const targetHeightNorm = Math.max(
      0.025,
      Math.min(0.35, heightPts / pageH)
    );

    const id = makeId('sig');
    commitSnapshot((prev) => ({
      ...prev,
      addedImages: [
        ...prev.addedImages,
        {
          id,
          pageIndex: activePage,
          left: 0.36,
          top: Math.min(0.88 - targetHeightNorm, 0.72),
          width: targetWidthNorm,
          height: targetHeightNorm,
          imageSource: pngDataUrl,
          rotationDegrees: 0,
          isSignature: true,
        },
      ],
    }));
    setSelectedItemId(id);
    setMode('select');
  };

  // Insert local image stamp onto current page with exact natural aspect ratio
  const handleInsertLocalImage = async () => {
    const picked = await pickImageFile('Insert Local Image');
    if (!picked) return;
    try {
      const dataUrl = await readLocalImageDataUrl(picked);
      const dims = await measureImageDimensions(dataUrl);
      const pageW = Math.max(1, activePageMeta.widthPts);
      const pageH = Math.max(1, activePageMeta.heightPts);
      let widthNorm = 0.32;
      let heightNorm = (widthNorm * pageW * (dims.height / dims.width)) / pageH;
      if (heightNorm > 0.48) {
        const scale = 0.48 / heightNorm;
        heightNorm = 0.48;
        widthNorm = Math.max(0.05, widthNorm * scale);
      }

      const id = makeId('img');
      commitSnapshot((prev) => ({
        ...prev,
        addedImages: [
          ...prev.addedImages,
          {
            id,
            pageIndex: activePage,
            left: Math.max(0.05, (1 - widthNorm) / 2),
            top: 0.26,
            width: widthNorm,
            height: Math.max(0.03, heightNorm),
            imageSource: dataUrl,
            rotationDegrees: 0,
            isSignature: false,
          },
        ],
      }));
      setSelectedItemId(id);
      setMode('select');
    } catch (err) {
      setSaveError(normalizeSaveError(err));
    }
  };

  // Build final PdfEditCommitRequest from current snapshot
  const buildCommitRequest = () => {
    if (!sourcePath) return null;

    const formUpdates: FormFieldUpdateOp[] = [];
    for (const f of formFields) {
      const cur = present.formValues[f.widgetId];
      const base = initialFormMap[f.widgetId];
      if (!cur || !base) continue;
      if (cur.textValue !== base.textValue || cur.checked !== base.checked) {
        formUpdates.push({
          pageIndex: f.pageIndex,
          annotationIndex: f.annotationIndex,
          fieldName: f.fieldName,
          fieldKind: f.fieldKind,
          textValue: cur.textValue,
          checked: cur.checked,
        });
      }
    }

    return {
      sourcePath,
      password: passwordMemory ?? null,
      addedTexts: present.addedTexts.map(({ id: _id, ...rest }) => rest),
      addedImages: present.addedImages.map(({ id: _id, ...rest }) => rest),
      annotations: present.annotations.map(({ id: _id, ...rest }) => rest),
      formUpdates,
      flattenForms,
    };
  };

  const handleSaveAsCopy = async () => {
    if (!sourcePath || saving) return;
    const req = buildCommitRequest();
    if (!req) return;

    const suggested = await suggestOutputCopyPath(sourcePath, '_edited');
    const dest = await pickSavePdfDestination(
      suggested,
      'Save Edited PDF Copy'
    );
    if (!dest) return;

    setSaving(true);
    setSaveError(null);
    setSaveOutcome(null);
    try {
      const outcome = await commitPdfEdits({
        request: req,
        destinationPath: dest,
      });
      setSaveOutcome(outcome);
      await clearRecoveryDraft(sourcePath);
    } catch (err) {
      setSaveError(normalizeSaveError(err));
    } finally {
      setSaving(false);
    }
  };
  saveAsCopyRef.current = handleSaveAsCopy;

  const executeReplaceOriginal = async () => {
    if (!sourcePath) return;
    const req = buildCommitRequest();
    if (!req) return;

    setConfirmReplaceOpen(false);
    setSaving(true);
    setSaveError(null);
    setSaveOutcome(null);
    try {
      const outcome = await commitPdfEdits({
        request: req,
        replaceOriginalPath: sourcePath,
      });
      setSaveOutcome(outcome);
      await clearRecoveryDraft(sourcePath);
      // Reload freshly replaced PDF so all committed edits become native PDF objects
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setSaveError(normalizeSaveError(err));
    } finally {
      setSaving(false);
    }
  };

  // Pick a PDF if none loaded yet
  const handlePickPdf = async () => {
    const picked = await pickPdfFiles(false);
    if (picked[0]) {
      openTool('edit', [picked[0]]);
    }
  };

  // Active page items & selected item lookups
  const currentPageTexts = present.addedTexts.filter(
    (t) => t.pageIndex === activePage
  );
  const currentPageImages = present.addedImages.filter(
    (i) => i.pageIndex === activePage
  );
  const currentPageAnnotations = present.annotations.filter(
    (a) => a.pageIndex === activePage
  );
  const currentPageForms = formFields.filter((f) => f.pageIndex === activePage);

  const selectedTextItem = present.addedTexts.find(
    (t) => t.id === selectedItemId
  );
  const selectedImageItem = present.addedImages.find(
    (i) => i.id === selectedItemId
  );
  const selectedAnnotationItem = present.annotations.find(
    (a) => a.id === selectedItemId
  );

  // Empty file state
  if (!sourcePath) {
    return (
      <div className="max-w-3xl mx-auto px-6 py-8">
        <button
          type="button"
          onClick={() => navigate('hub')}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-100 mb-5"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to Tools</span>
        </button>

        <div className="p-8 rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-center shadow-2xs">
          <div className="w-12 h-12 rounded-2xl bg-violet-500/10 text-violet-600 dark:text-violet-400 flex items-center justify-center mx-auto mb-4">
            <FilePenLine className="w-6 h-6" />
          </div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-zinc-100">
            Edit PDF
          </h1>
          <p className="mt-1.5 text-xs text-slate-500 dark:text-zinc-400 max-w-md mx-auto">
            Add text, cover and replace existing text, sign, insert images,
            highlight, draw, and fill forms.
          </p>
          <button
            type="button"
            onClick={handlePickPdf}
            className="mt-6 inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white transition-colors"
          >
            <FilePlus2 className="w-4 h-4" />
            <span>Select PDF to Edit</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col overflow-hidden bg-slate-100 dark:bg-zinc-950">
      {/* Top Primary Editor Bar */}
      <div className="px-4 py-2 bg-white dark:bg-zinc-900 border-b border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2 shrink-0">
        {/* Left: Back, Sidebar toggle, Filename, Undo/Redo */}
        <div className="flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            onClick={() => navigate('hub')}
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800"
            title="Back to Tools"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Tools</span>
          </button>

          <button
            type="button"
            onClick={() => setSidebarOpen((v) => !v)}
            className={`p-1.5 rounded-lg transition-colors ${
              sidebarOpen
                ? 'bg-slate-200/80 dark:bg-zinc-800 text-slate-900 dark:text-zinc-100'
                : 'text-slate-500 hover:bg-slate-100 dark:hover:bg-zinc-800'
            }`}
            title="Toggle page thumbnails"
          >
            <LayoutPanelLeft className="w-4 h-4" />
          </button>

          <span className="text-xs font-semibold text-slate-800 dark:text-zinc-100 truncate max-w-[160px] md:max-w-[220px] px-1">
            {docInfo?.fileName ?? 'Loading...'}
          </span>

          <div className="h-4 w-px bg-slate-200 dark:bg-zinc-800 mx-0.5" />

          <button
            type="button"
            disabled={past.length === 0}
            onClick={handleUndo}
            title="Undo (Ctrl+Z)"
            className="p-1.5 rounded-lg text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35"
          >
            <Undo2 className="w-4 h-4" />
          </button>
          <button
            type="button"
            disabled={future.length === 0}
            onClick={handleRedo}
            title="Redo (Ctrl+Y)"
            className="p-1.5 rounded-lg text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35"
          >
            <Redo2 className="w-4 h-4" />
          </button>
        </div>

        {/* Center: Clean Mode Switcher */}
        {docInfo && !docInfo.needsPassword && !docInfo.errorMessage && (
          <div className="flex items-center gap-1 bg-slate-100 dark:bg-zinc-800/90 p-1 rounded-xl text-xs">
            <button
              type="button"
              onClick={() => setMode('select')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium transition-colors ${
                mode === 'select'
                  ? 'bg-white dark:bg-zinc-900 text-slate-900 dark:text-zinc-100 shadow-2xs'
                  : 'text-slate-600 dark:text-zinc-300 hover:text-slate-900'
              }`}
              title="Select, move, resize items, and fill form fields"
            >
              <MousePointer className="w-3.5 h-3.5" />
              <span>
                Select{formFields.length > 0 ? ` / Forms (${formFields.length})` : ''}
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMode('addText');
                setSelectedItemId(null);
              }}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium transition-colors ${
                mode === 'addText'
                  ? 'bg-white dark:bg-zinc-900 text-rose-600 dark:text-rose-400 shadow-2xs'
                  : 'text-slate-600 dark:text-zinc-300 hover:text-slate-900'
              }`}
              title="Click or drag on page to add new text"
            >
              <Type className="w-3.5 h-3.5" />
              <span>Add Text</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMode('coverText');
                setSelectedItemId(null);
              }}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium transition-colors ${
                mode === 'coverText'
                  ? 'bg-white dark:bg-zinc-900 text-rose-600 dark:text-rose-400 shadow-2xs'
                  : 'text-slate-600 dark:text-zinc-300 hover:text-slate-900'
              }`}
              title="Drag over any area to match the page background and type replacement text over it"
            >
              <Eraser className="w-3.5 h-3.5" />
              <span>Cover & Text</span>
            </button>

            <button
              type="button"
              onClick={() => setSigModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium text-slate-600 dark:text-zinc-300 hover:bg-white/60 dark:hover:bg-zinc-900/60"
              title="Add signature"
            >
              <PenTool className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" />
              <span>Sign</span>
            </button>

            <button
              type="button"
              onClick={handleInsertLocalImage}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium text-slate-600 dark:text-zinc-300 hover:bg-white/60 dark:hover:bg-zinc-900/60"
              title="Insert local image or stamp"
            >
              <ImagePlus className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">Image</span>
            </button>

            <div ref={markupMenuRef} className="relative">
              {(() => {
                const activeMarkupMeta =
                  ALL_MARKUP_TOOLS.find((t) => t.id === markupTool) ??
                  ALL_MARKUP_TOOLS[0];
                const ActiveMarkupIcon =
                  mode === 'markup' ? activeMarkupMeta.icon : Highlighter;
                return (
                  <button
                    type="button"
                    onClick={() => setMarkupMenuOpen((open) => !open)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium transition-colors ${
                      mode === 'markup' || markupMenuOpen
                        ? 'bg-white dark:bg-zinc-900 text-rose-600 dark:text-rose-400 shadow-2xs'
                        : 'text-slate-600 dark:text-zinc-300 hover:text-slate-900'
                    }`}
                    title="Highlight, Underline, Strikethrough, Pen & Shapes"
                  >
                    <ActiveMarkupIcon className="w-3.5 h-3.5" />
                    <span>
                      {mode === 'markup' ? activeMarkupMeta.label : 'Markup'}
                    </span>
                    <ChevronDown
                      className={`w-3 h-3 transition-transform ${
                        markupMenuOpen ? 'rotate-180' : ''
                      }`}
                    />
                  </button>
                );
              })()}

              {markupMenuOpen && (
                <div className="absolute right-0 top-full mt-1.5 w-48 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-xl py-1.5 z-50">
                  {MARKUP_GROUPS.map((group, groupIdx) => (
                    <div
                      key={group.label}
                      className={
                        groupIdx > 0
                          ? 'mt-1 pt-1 border-t border-slate-100 dark:border-zinc-800'
                          : ''
                      }
                    >
                      <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-zinc-500">
                        {group.label}
                      </div>
                      {group.items.map((item) => {
                        const Icon = item.icon;
                        const isActive =
                          mode === 'markup' && markupTool === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => {
                              setMode('markup');
                              setMarkupTool(item.id);
                              setSelectedItemId(null);
                              setMarkupMenuOpen(false);
                            }}
                            className={`w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 transition-colors ${
                              isActive
                                ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400 font-semibold'
                                : 'text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800'
                            }`}
                          >
                            <Icon className="w-3.5 h-3.5 shrink-0" />
                            <span>{item.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Right: Zoom + Save as Copy + Replace Original */}
        <div className="flex items-center gap-1.5">
          <div className="hidden md:flex items-center gap-0.5 bg-slate-100 dark:bg-zinc-800 rounded-lg px-1 py-0.5 text-xs">
            <button
              type="button"
              onClick={() =>
                setZoom((z) => Math.max(0.55, Number((z - 0.15).toFixed(2))))
              }
              className="p-1 rounded hover:bg-white dark:hover:bg-zinc-700"
              title="Zoom out"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <span className="px-1.5 tabular-nums text-[11px] font-medium text-slate-700 dark:text-zinc-200">
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              onClick={() =>
                setZoom((z) => Math.min(2.6, Number((z + 0.15).toFixed(2))))
              }
              className="p-1 rounded hover:bg-white dark:hover:bg-zinc-700"
              title="Zoom in"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          {docInfo && !docInfo.isEncrypted && (
            <button
              type="button"
              disabled={saving || !docInfo || docInfo.needsPassword}
              onClick={() => setConfirmReplaceOpen(true)}
              className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-200 disabled:opacity-40"
              title="Safely replace original PDF (moves old version to Windows Recycle Bin)"
            >
              Replace
            </button>
          )}

          {docInfo?.isEncrypted && !docInfo.needsPassword && (
            <span
              className="hidden sm:inline text-[11px] text-amber-600 dark:text-amber-400 font-medium"
              title="Original password-protected PDF is kept untouched; Save as Copy writes an unlocked copy"
            >
              Saves unlocked copy
            </span>
          )}

          <button
            type="button"
            disabled={saving || !docInfo || docInfo.needsPassword}
            onClick={handleSaveAsCopy}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white disabled:opacity-40 transition-colors"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{saving ? 'Saving...' : 'Save as Copy'}</span>
          </button>
        </div>
      </div>

      {/* Fixed-Height Single-Row Contextual Sub-Toolbar (prevents layout shift / PDF jumping) */}
      {docInfo && !docInfo.needsPassword && !docInfo.errorMessage && (
        <div className="h-10 px-4 bg-slate-50 dark:bg-zinc-900/75 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-3 text-xs shrink-0 overflow-x-auto">
          <div className="flex items-center gap-2 whitespace-nowrap min-w-0">
            {selectedTextItem ? (
              /* Selected Text Box Inspector */
              <div className="flex items-center gap-1.5">
                <select
                  value={selectedTextItem.fontFamily}
                  onChange={(e) => {
                    const val = e.target.value;
                    commitSnapshot((prev) => ({
                      ...prev,
                      addedTexts: prev.addedTexts.map((t) =>
                        t.id === selectedTextItem.id
                          ? { ...t, fontFamily: val }
                          : t
                      ),
                    }));
                  }}
                  className="px-2 py-0.5 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700"
                >
                  {FONT_FAMILIES.map((f) => (
                    <option key={f.value} value={f.value}>
                      {f.label}
                    </option>
                  ))}
                </select>

                <input
                  type="number"
                  min={6}
                  max={96}
                  value={Math.round(selectedTextItem.fontSizePts)}
                  onChange={(e) => {
                    const sz = Math.max(
                      6,
                      Math.min(96, Number(e.target.value) || 12)
                    );
                    commitSnapshot((prev) => ({
                      ...prev,
                      addedTexts: prev.addedTexts.map((t) =>
                        t.id === selectedTextItem.id
                          ? { ...t, fontSizePts: sz }
                          : t
                      ),
                    }));
                  }}
                  className="w-14 px-1.5 py-0.5 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700"
                />

                <button
                  type="button"
                  onClick={() =>
                    commitSnapshot((prev) => ({
                      ...prev,
                      addedTexts: prev.addedTexts.map((t) =>
                        t.id === selectedTextItem.id
                          ? { ...t, bold: !t.bold }
                          : t
                      ),
                    }))
                  }
                  className={`p-1 rounded border ${
                    selectedTextItem.bold
                      ? 'bg-rose-600 text-white border-rose-600'
                      : 'bg-white dark:bg-zinc-800 border-slate-200 dark:border-zinc-700'
                  }`}
                  title="Bold"
                >
                  <Bold className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={() =>
                    commitSnapshot((prev) => ({
                      ...prev,
                      addedTexts: prev.addedTexts.map((t) =>
                        t.id === selectedTextItem.id
                          ? { ...t, italic: !t.italic }
                          : t
                      ),
                    }))
                  }
                  className={`p-1 rounded border ${
                    selectedTextItem.italic
                      ? 'bg-rose-600 text-white border-rose-600'
                      : 'bg-white dark:bg-zinc-800 border-slate-200 dark:border-zinc-700'
                  }`}
                  title="Italic"
                >
                  <Italic className="w-3.5 h-3.5" />
                </button>

                <input
                  type="color"
                  value={selectedTextItem.colorHex}
                  onChange={(e) => {
                    const hex = e.target.value;
                    commitSnapshot((prev) => ({
                      ...prev,
                      addedTexts: prev.addedTexts.map((t) =>
                        t.id === selectedTextItem.id
                          ? { ...t, colorHex: hex }
                          : t
                      ),
                    }));
                  }}
                  title="Text color"
                  className="w-6 h-6 rounded cursor-pointer border-0 bg-transparent"
                />

                {selectedTextItem.coverBackgroundHex && (
                  <label className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                    <span>Cover:</span>
                    <input
                      type="color"
                      value={selectedTextItem.coverBackgroundHex}
                      onChange={(e) => {
                        const hex = e.target.value;
                        commitSnapshot((prev) => ({
                          ...prev,
                          addedTexts: prev.addedTexts.map((t) =>
                            t.id === selectedTextItem.id
                              ? { ...t, coverBackgroundHex: hex }
                              : t
                          ),
                        }));
                      }}
                      title="Sampled cover mask color"
                      className="w-6 h-6 rounded cursor-pointer border-0 bg-transparent"
                    />
                  </label>
                )}

                <button
                  type="button"
                  onClick={() => {
                    const id = selectedTextItem.id;
                    setSelectedItemId(null);
                    commitSnapshot((prev) => ({
                      ...prev,
                      addedTexts: prev.addedTexts.filter((t) => t.id !== id),
                    }));
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-rose-500/10 text-rose-600 hover:bg-rose-500/20"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Delete</span>
                </button>
              </div>
            ) : selectedImageItem ? (
              /* Selected Image / Signature Inspector */
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-medium text-slate-600 dark:text-zinc-300">
                  {selectedImageItem.isSignature ? 'Signature' : 'Image'}
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    const targetId = selectedImageItem.id;
                    const rotatedUrl = await rotateDataUrl90Cw(
                      selectedImageItem.imageSource
                    );
                    const pageW = Math.max(1, activePageMeta.widthPts);
                    const pageH = Math.max(1, activePageMeta.heightPts);
                    const oldWPts = selectedImageItem.width * pageW;
                    const oldHPts = selectedImageItem.height * pageH;
                    let newWNorm = oldHPts / pageW;
                    let newHNorm = oldWPts / pageH;
                    if (newWNorm > 0.92) {
                      const s = 0.92 / newWNorm;
                      newWNorm = 0.92;
                      newHNorm *= s;
                    }
                    if (newHNorm > 0.92) {
                      const s = 0.92 / newHNorm;
                      newHNorm = 0.92;
                      newWNorm *= s;
                    }
                    commitSnapshot((prev) => ({
                      ...prev,
                      addedImages: prev.addedImages.map((img) =>
                        img.id === targetId
                          ? {
                              ...img,
                              imageSource: rotatedUrl,
                              width: newWNorm,
                              height: newHNorm,
                              left: Math.min(img.left, 1 - newWNorm),
                              top: Math.min(img.top, 1 - newHNorm),
                              rotationDegrees: 0,
                            }
                          : img
                      ),
                    }));
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700"
                >
                  <RotateCw className="w-3 h-3" />
                  <span>Rotate 90°</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const id = selectedImageItem.id;
                    setSelectedItemId(null);
                    commitSnapshot((prev) => ({
                      ...prev,
                      addedImages: prev.addedImages.filter((i) => i.id !== id),
                    }));
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-rose-500/10 text-rose-600 hover:bg-rose-500/20"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Delete</span>
                </button>
              </div>
            ) : selectedAnnotationItem ? (
              /* Selected Annotation / Shape / Ink Inspector */
              <div className="flex items-center gap-2">
                <div className="flex items-center gap-1">
                  {COLOR_PRESETS.map((hex) => {
                    const currentHex =
                      selectedAnnotationItem.kind === 'shape'
                        ? selectedAnnotationItem.strokeColorHex
                        : selectedAnnotationItem.colorHex;
                    return (
                      <button
                        key={hex}
                        type="button"
                        onClick={() => {
                          const id = selectedAnnotationItem.id;
                          commitSnapshot((prev) => ({
                            ...prev,
                            annotations: prev.annotations.map((a) => {
                              if (a.id !== id) return a;
                              if (a.kind === 'shape') {
                                return { ...a, strokeColorHex: hex };
                              }
                              return { ...a, colorHex: hex };
                            }),
                          }));
                        }}
                        style={{ backgroundColor: hex }}
                        className={`w-4 h-4 rounded-full ${
                          currentHex.toLowerCase() === hex.toLowerCase()
                            ? 'ring-2 ring-offset-1 ring-rose-500 dark:ring-offset-zinc-900'
                            : ''
                        }`}
                      />
                    );
                  })}
                </div>

                {(selectedAnnotationItem.kind === 'freehandInk' ||
                  selectedAnnotationItem.kind === 'shape') && (
                  <label className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                    <span>Width:</span>
                    <select
                      value={selectedAnnotationItem.strokeWidthPts}
                      onChange={(e) => {
                        const width = Number(e.target.value);
                        const id = selectedAnnotationItem.id;
                        commitSnapshot((prev) => ({
                          ...prev,
                          annotations: prev.annotations.map((a) =>
                            a.id === id &&
                            (a.kind === 'freehandInk' || a.kind === 'shape')
                              ? { ...a, strokeWidthPts: width }
                              : a
                          ),
                        }));
                      }}
                      className="px-1.5 py-0.5 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700"
                    >
                      <option value={1.2}>Thin</option>
                      <option value={2.2}>Medium</option>
                      <option value={4.0}>Thick</option>
                    </select>
                  </label>
                )}

                <button
                  type="button"
                  onClick={() => {
                    const id = selectedAnnotationItem.id;
                    setSelectedItemId(null);
                    commitSnapshot((prev) => ({
                      ...prev,
                      annotations: prev.annotations.filter((a) => a.id !== id),
                    }));
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-rose-500/10 text-rose-600 hover:bg-rose-500/20"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Delete</span>
                </button>
              </div>
            ) : mode === 'select' ? (
              <span className="text-[11px] text-slate-600 dark:text-zinc-300">
                {formFields.length > 0
                  ? 'Click any inserted item to move or edit it, or click a form field to fill it.'
                  : 'Click any inserted item to move, resize, or edit it.'}
              </span>
            ) : mode === 'addText' || mode === 'coverText' ? (
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-slate-500 hidden sm:inline">
                  {mode === 'coverText'
                    ? 'Drag over text to cover and replace:'
                    : 'Click or drag on page to add text:'}
                </span>
                <select
                  value={defaultFontFamily}
                  onChange={(e) => setDefaultFontFamily(e.target.value)}
                  className="px-2 py-0.5 rounded-md bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-xs"
                >
                  {FONT_FAMILIES.map((f) => (
                    <option key={f.value} value={f.value}>
                      {f.label}
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  min={6}
                  max={96}
                  value={defaultFontSize}
                  onChange={(e) =>
                    setDefaultFontSize(
                      Math.max(6, Math.min(96, Number(e.target.value) || 12))
                    )
                  }
                  className="w-14 px-2 py-0.5 rounded-md bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-xs"
                  title="Font size (pt)"
                />
                <div className="flex items-center gap-1">
                  {COLOR_PRESETS.slice(0, 5).map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      onClick={() => setActiveColor(hex)}
                      style={{ backgroundColor: hex }}
                      className={`w-4 h-4 rounded-full ${
                        activeColor === hex
                          ? 'ring-2 ring-offset-1 ring-rose-500 dark:ring-offset-zinc-900'
                          : ''
                      }`}
                    />
                  ))}
                </div>
              </div>
            ) : (
              /* Active Markup Tool Options */
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-slate-500">Color:</span>

                <div className="flex items-center gap-1">
                  {COLOR_PRESETS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      onClick={() => setMarkupColor(hex)}
                      style={{ backgroundColor: hex }}
                      className={`w-4 h-4 rounded-full ${
                        markupColor === hex
                          ? 'ring-2 ring-offset-1 ring-rose-500 dark:ring-offset-zinc-900'
                          : ''
                      }`}
                    />
                  ))}
                </div>

                {(markupTool === 'pen' ||
                  markupTool === 'rectangle' ||
                  markupTool === 'ellipse' ||
                  markupTool === 'line' ||
                  markupTool === 'arrow') && (
                  <label className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                    <span>Width:</span>
                    <select
                      value={strokeWidthPts}
                      onChange={(e) => setStrokeWidthPts(Number(e.target.value))}
                      className="px-1.5 py-0.5 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700"
                    >
                      <option value={1.2}>Thin</option>
                      <option value={2.2}>Medium</option>
                      <option value={4.0}>Thick</option>
                    </select>
                  </label>
                )}
              </div>
            )}
          </div>

          {/* Right side of Sub-Toolbar: Form Flatten Toggle */}
          {formFields.length > 0 && (
            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none whitespace-nowrap shrink-0 text-[11px] font-medium text-slate-700 dark:text-zinc-200">
              <input
                type="checkbox"
                checked={flattenForms}
                onChange={(e) => setFlattenForms(e.target.checked)}
                className="rounded accent-rose-600"
              />
              <CheckSquare className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" />
              <span>Flatten forms</span>
            </label>
          )}
        </div>
      )}

      {/* Main Body: Left Page Strip + Interactive Page Canvas */}
      <div className="flex-1 flex overflow-hidden">
        {sidebarOpen &&
          docInfo &&
          !docInfo.needsPassword &&
          docInfo.pages.length > 0 && (
            <aside className="w-44 shrink-0 border-r border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-900/90 overflow-y-auto p-2 space-y-2">
              {docInfo.pages.map((p) => (
                <EditorThumbButton
                  key={p.pageIndex}
                  docPath={sourcePath}
                  password={passwordMemory}
                  pageIndex={p.pageIndex}
                  active={activePage === p.pageIndex}
                  editBadgeCount={pageEditCounts[p.pageIndex] ?? 0}
                  onClick={() => {
                    setActivePage(p.pageIndex);
                    setSelectedItemId(null);
                  }}
                />
              ))}
            </aside>
          )}

        {/* Scrollable Canvas Area */}
        <div
          ref={canvasScrollRef}
          className="flex-1 overflow-auto p-5"
        >
          <div className="max-w-5xl mx-auto">
            {/* Crash-Recovery Restore Banner */}
            {pendingRecovery && (
              <div className="mb-4 p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <History className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                  <p className="text-xs text-slate-800 dark:text-zinc-200">
                    Unsaved edits from{' '}
                    <span className="font-semibold">
                      {new Date(
                        pendingRecovery.savedAtUnix * 1000
                      ).toLocaleTimeString()}
                    </span>{' '}
                    were found for this PDF. Restore them?
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleRestoreRecoveryDraft}
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-600 hover:bg-amber-700 text-white"
                  >
                    Restore Draft
                  </button>
                  <button
                    type="button"
                    onClick={handleDiscardRecoveryDraft}
                    className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300"
                  >
                    Discard
                  </button>
                </div>
              </div>
            )}

            {/* Save Banners */}
            <SaveSuccessBanner
              outcome={saveOutcome}
              onDismiss={() => setSaveOutcome(null)}
            />
            <SaveErrorBanner
              error={saveError}
              onRetryReplace={() => void executeReplaceOriginal()}
              onFallbackSaveCopy={() => void handleSaveAsCopy()}
              onDismiss={() => setSaveError(null)}
            />

            {/* Encrypted PDF Unlock Card */}
            {docInfo?.needsPassword ? (
              <InlinePasswordCard
                fileName={docInfo.fileName}
                errorMessage={docInfo.errorMessage}
                onUnlock={(pwd) => setPasswordMemory(pwd)}
              />
            ) : docInfo?.errorMessage ? (
              <div className="p-6 rounded-xl bg-white dark:bg-zinc-900 border border-rose-500/30 text-center text-xs text-rose-600">
                {docInfo.errorMessage}
              </div>
            ) : loadingDoc || !docInfo ? (
              <div className="p-12 text-center text-xs text-slate-400">
                Loading PDF...
              </div>
            ) : (
              /* Interactive Page Surface */
              <div
                ref={pageSurfaceRef}
                onDragStart={(e) => e.preventDefault()}
                onPointerDown={handleSurfacePointerDown}
                onPointerMove={handleSurfacePointerMove}
                onPointerUp={handleSurfacePointerUp}
                onPointerCancel={cancelActivePointerGesture}
                style={{
                  width: `${displayWidthPx}px`,
                  height: `${displayHeightPx}px`,
                }}
                className={`relative mx-auto bg-white shadow-lg border border-slate-200 dark:border-zinc-800 select-none overflow-hidden ${
                  mode === 'addText' ||
                  mode === 'coverText' ||
                  mode === 'markup'
                    ? 'cursor-crosshair'
                    : 'cursor-default'
                }`}
              >
                {/* Base Rendered PDF Page Bitmap */}
                {pageBitmapUrl ? (
                  <img
                    src={pageBitmapUrl}
                    alt={`Page ${activePage + 1}`}
                    draggable={false}
                    className="w-full h-full block object-fill pointer-events-none"
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center text-xs text-slate-400 pointer-events-none">
                    Rendering page {activePage + 1}...
                  </div>
                )}

                {/* 1. Vector SVG Layer for Freehand Ink & Shapes (Rectangle, Ellipse, Line, Arrow) */}
                <svg
                  viewBox="0 0 1000 1000"
                  preserveAspectRatio="none"
                  style={{ pointerEvents: 'none' }}
                  className="absolute inset-0 z-10 w-full h-full"
                >
                  {currentPageAnnotations.map((ann) => {
                    const isSel = ann.id === selectedItemId;
                    if (ann.kind === 'freehandInk') {
                      const d = ann.points
                        .map(
                          ([x, y], idx) =>
                            `${idx === 0 ? 'M' : 'L'} ${x * 1000} ${y * 1000}`
                        )
                        .join(' ');
                      const sw = ann.strokeWidthPts * 1.6;
                      return (
                        <g
                          key={ann.id}
                          onPointerDown={(e) =>
                            beginInkGesture(e, ann.id, ann.points)
                          }
                          className="cursor-move"
                        >
                          <path
                            d={d}
                            fill="none"
                            stroke="transparent"
                            strokeWidth={Math.max(18, sw + 14)}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            style={{ pointerEvents: 'stroke' }}
                          />
                          <path
                            d={d}
                            fill="none"
                            stroke={ann.colorHex}
                            strokeWidth={sw}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            style={{ pointerEvents: 'none' }}
                            className={isSel ? 'opacity-85' : ''}
                          />
                        </g>
                      );
                    }
                    if (ann.kind === 'shape') {
                      const x1 = ann.startX * 1000;
                      const y1 = ann.startY * 1000;
                      const x2 = ann.endX * 1000;
                      const y2 = ann.endY * 1000;
                      const sw = ann.strokeWidthPts * 1.6;
                      const hitW = Math.max(18, sw + 14);

                      if (ann.shapeType === 'rectangle') {
                        const rx = Math.min(x1, x2);
                        const ry = Math.min(y1, y2);
                        const rw = Math.abs(x2 - x1);
                        const rh = Math.abs(y2 - y1);
                        return (
                          <g
                            key={ann.id}
                            onPointerDown={(e) =>
                              beginShapeGesture(
                                e,
                                'move',
                                ann.id,
                                ann.startX,
                                ann.startY,
                                ann.endX,
                                ann.endY
                              )
                            }
                            className="cursor-move"
                          >
                            <rect
                              x={rx}
                              y={ry}
                              width={rw}
                              height={rh}
                              fill="none"
                              stroke="transparent"
                              strokeWidth={hitW}
                              style={{ pointerEvents: 'stroke' }}
                            />
                            <rect
                              x={rx}
                              y={ry}
                              width={rw}
                              height={rh}
                              fill={ann.fillColorHex ?? 'none'}
                              stroke={ann.strokeColorHex}
                              strokeWidth={sw}
                              style={{ pointerEvents: 'none' }}
                            />
                          </g>
                        );
                      }
                      if (ann.shapeType === 'ellipse') {
                        const cx = (x1 + x2) / 2;
                        const cy = (y1 + y2) / 2;
                        const erx = Math.abs(x2 - x1) / 2;
                        const ery = Math.abs(y2 - y1) / 2;
                        return (
                          <g
                            key={ann.id}
                            onPointerDown={(e) =>
                              beginShapeGesture(
                                e,
                                'move',
                                ann.id,
                                ann.startX,
                                ann.startY,
                                ann.endX,
                                ann.endY
                              )
                            }
                            className="cursor-move"
                          >
                            <ellipse
                              cx={cx}
                              cy={cy}
                              rx={erx}
                              ry={ery}
                              fill="none"
                              stroke="transparent"
                              strokeWidth={hitW}
                              style={{ pointerEvents: 'stroke' }}
                            />
                            <ellipse
                              cx={cx}
                              cy={cy}
                              rx={erx}
                              ry={ery}
                              fill={ann.fillColorHex ?? 'none'}
                              stroke={ann.strokeColorHex}
                              strokeWidth={sw}
                              style={{ pointerEvents: 'none' }}
                            />
                          </g>
                        );
                      }
                      return (
                        <g
                          key={ann.id}
                          onPointerDown={(e) =>
                            beginShapeGesture(
                              e,
                              'move',
                              ann.id,
                              ann.startX,
                              ann.startY,
                              ann.endX,
                              ann.endY
                            )
                          }
                          className="cursor-move"
                        >
                          <line
                            x1={x1}
                            y1={y1}
                            x2={x2}
                            y2={y2}
                            stroke="transparent"
                            strokeWidth={hitW}
                            strokeLinecap="round"
                            style={{ pointerEvents: 'stroke' }}
                          />
                          <line
                            x1={x1}
                            y1={y1}
                            x2={x2}
                            y2={y2}
                            stroke={ann.strokeColorHex}
                            strokeWidth={sw}
                            strokeLinecap="round"
                            style={{ pointerEvents: 'none' }}
                          />
                          {ann.shapeType === 'arrow' &&
                            (() => {
                              const angle = Math.atan2(y2 - y1, x2 - x1);
                              const hLen = 18;
                              const wx1 =
                                x2 +
                                hLen * Math.cos(angle + Math.PI - 0.48);
                              const wy1 =
                                y2 +
                                hLen * Math.sin(angle + Math.PI - 0.48);
                              const wx2 =
                                x2 +
                                hLen * Math.cos(angle + Math.PI + 0.48);
                              const wy2 =
                                y2 +
                                hLen * Math.sin(angle + Math.PI + 0.48);
                              const pts = `${wx1},${wy1} ${x2},${y2} ${wx2},${wy2}`;
                              return (
                                <>
                                  <polyline
                                    points={pts}
                                    fill="none"
                                    stroke="transparent"
                                    strokeWidth={hitW}
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    style={{ pointerEvents: 'stroke' }}
                                  />
                                  <polyline
                                    points={pts}
                                    fill="none"
                                    stroke={ann.strokeColorHex}
                                    strokeWidth={sw}
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    style={{ pointerEvents: 'none' }}
                                  />
                                </>
                              );
                            })()}
                        </g>
                      );
                    }
                    return null;
                  })}

                  {/* Live Draft Ink Stroke while drawing */}
                  {draftInkPoints && draftInkPoints.length >= 2 && (
                    <path
                      d={draftInkPoints
                        .map(
                          ([x, y], idx) =>
                            `${idx === 0 ? 'M' : 'L'} ${x * 1000} ${y * 1000}`
                        )
                        .join(' ')}
                      fill="none"
                      stroke={markupColor}
                      strokeWidth={strokeWidthPts * 1.6}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  )}
                </svg>

                {/* Selection & Resize/Endpoint Handles for Selected Vector Shapes & Freehand Ink */}
                {selectedAnnotationItem &&
                  selectedAnnotationItem.pageIndex === activePage &&
                  selectedAnnotationItem.kind === 'freehandInk' &&
                  (() => {
                    const { minX, minY, maxX, maxY } = getInkBounds(
                      selectedAnnotationItem.points
                    );
                    const pad = 0.008;
                    const left = Math.max(0, minX - pad);
                    const top = Math.max(0, minY - pad);
                    const width = Math.min(1 - left, maxX - minX + pad * 2);
                    const height = Math.min(1 - top, maxY - minY + pad * 2);
                    return (
                      <div
                        style={{
                          left: `${left * 100}%`,
                          top: `${top * 100}%`,
                          width: `${Math.max(0.02, width) * 100}%`,
                          height: `${Math.max(0.02, height) * 100}%`,
                        }}
                        onPointerDown={(e) =>
                          beginInkGesture(
                            e,
                            selectedAnnotationItem.id,
                            selectedAnnotationItem.points
                          )
                        }
                        className="absolute z-20 border border-dashed border-rose-500 rounded cursor-move"
                      />
                    );
                  })()}

                {selectedAnnotationItem &&
                  selectedAnnotationItem.pageIndex === activePage &&
                  selectedAnnotationItem.kind === 'shape' &&
                  (selectedAnnotationItem.shapeType === 'line' ||
                  selectedAnnotationItem.shapeType === 'arrow' ? (
                    <>
                      <div
                        style={{
                          left: `${selectedAnnotationItem.startX * 100}%`,
                          top: `${selectedAnnotationItem.startY * 100}%`,
                        }}
                        onPointerDown={(e) =>
                          beginShapeGesture(
                            e,
                            'shapeStart',
                            selectedAnnotationItem.id,
                            selectedAnnotationItem.startX,
                            selectedAnnotationItem.startY,
                            selectedAnnotationItem.endX,
                            selectedAnnotationItem.endY
                          )
                        }
                        title="Drag start point"
                        className="absolute z-30 -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-rose-600 border-2 border-white shadow cursor-grab active:cursor-grabbing"
                      />
                      <div
                        style={{
                          left: `${selectedAnnotationItem.endX * 100}%`,
                          top: `${selectedAnnotationItem.endY * 100}%`,
                        }}
                        onPointerDown={(e) =>
                          beginShapeGesture(
                            e,
                            'shapeEnd',
                            selectedAnnotationItem.id,
                            selectedAnnotationItem.startX,
                            selectedAnnotationItem.startY,
                            selectedAnnotationItem.endX,
                            selectedAnnotationItem.endY
                          )
                        }
                        title="Drag end point"
                        className="absolute z-30 -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-rose-600 border-2 border-white shadow cursor-grab active:cursor-grabbing"
                      />
                    </>
                  ) : (
                    (() => {
                      const minX = Math.min(
                        selectedAnnotationItem.startX,
                        selectedAnnotationItem.endX
                      );
                      const minY = Math.min(
                        selectedAnnotationItem.startY,
                        selectedAnnotationItem.endY
                      );
                      const w = Math.abs(
                        selectedAnnotationItem.endX -
                          selectedAnnotationItem.startX
                      );
                      const h = Math.abs(
                        selectedAnnotationItem.endY -
                          selectedAnnotationItem.startY
                      );
                      return (
                        <div
                          style={{
                            left: `${minX * 100}%`,
                            top: `${minY * 100}%`,
                            width: `${w * 100}%`,
                            height: `${h * 100}%`,
                          }}
                          className="absolute z-20 border border-dashed border-rose-500 pointer-events-none"
                        >
                          <CornerResizeHandles
                            onStartResize={(e, corner) =>
                              beginShapeGesture(
                                e,
                                'resize',
                                selectedAnnotationItem.id,
                                selectedAnnotationItem.startX,
                                selectedAnnotationItem.startY,
                                selectedAnnotationItem.endX,
                                selectedAnnotationItem.endY,
                                corner
                              )
                            }
                          />
                        </div>
                      );
                    })()
                  ))}

                {/* 2. Text Markup Annotations (Highlight, Underline, Strikethrough) */}
                {currentPageAnnotations.map((ann) => {
                  const isSel = ann.id === selectedItemId;
                  if (ann.kind === 'textMarkup') {
                    return (
                      <div
                        key={ann.id}
                        style={{
                          left: `${ann.left * 100}%`,
                          top: `${ann.top * 100}%`,
                          width: `${ann.width * 100}%`,
                          height: `${ann.height * 100}%`,
                          backgroundColor:
                            ann.markupType === 'highlight'
                              ? `${ann.colorHex}58`
                              : 'transparent',
                          borderBottom:
                            ann.markupType === 'underline'
                              ? `2.5px solid ${ann.colorHex}`
                              : undefined,
                        }}
                        onPointerDown={(e) =>
                          beginItemGesture(
                            e,
                            'move',
                            'textMarkup',
                            ann.id,
                            ann.left,
                            ann.top,
                            ann.width,
                            ann.height
                          )
                        }
                        className={`absolute z-15 cursor-move ${
                          isSel ? 'ring-2 ring-rose-500' : 'hover:ring-1 hover:ring-rose-400/70'
                        }`}
                      >
                        {ann.markupType === 'strikeout' && (
                          <div
                            style={{ backgroundColor: ann.colorHex }}
                            className="w-full h-[2.5px] absolute top-1/2 -translate-y-1/2 pointer-events-none"
                          />
                        )}
                        {isSel && (
                          <CornerResizeHandles
                            small
                            onStartResize={(e, corner) =>
                              beginItemGesture(
                                e,
                                'resize',
                                'textMarkup',
                                ann.id,
                                ann.left,
                                ann.top,
                                ann.width,
                                ann.height,
                                corner
                              )
                            }
                          />
                        )}
                      </div>
                    );
                  }
                  return null;
                })}

                {/* 4. Added Text & Cover-and-Text Boxes */}
                {currentPageTexts.map((tb) => {
                  const isSel = tb.id === selectedItemId;
                  const fontCss =
                    tb.fontFamily === 'serif'
                      ? 'Georgia, "Times New Roman", serif'
                      : tb.fontFamily === 'mono'
                        ? 'Consolas, "Courier New", monospace'
                        : 'Calibri, Arial, sans-serif';
                  return (
                    <div
                      key={tb.id}
                      style={{
                        left: `${tb.left * 100}%`,
                        top: `${tb.top * 100}%`,
                        width: `${tb.width * 100}%`,
                        height: `${tb.height * 100}%`,
                        backgroundColor:
                          tb.coverBackgroundHex ?? 'transparent',
                      }}
                      onPointerDown={(e) =>
                        beginItemGesture(
                          e,
                          'move',
                          'text',
                          tb.id,
                          tb.left,
                          tb.top,
                          tb.width,
                          tb.height
                        )
                      }
                      className={`absolute z-20 group ${
                        isSel
                          ? 'ring-2 ring-rose-500'
                          : 'ring-1 ring-dashed ring-slate-400/60 hover:ring-rose-400'
                      }`}
                    >
                      <textarea
                        dir="auto"
                        value={tb.text}
                        placeholder={
                          isSel
                            ? tb.coverBackgroundHex
                              ? 'Type over covered area...'
                              : 'Type text...'
                            : ''
                        }
                        onPointerDown={(e) => {
                          setSelectedItemId(tb.id);
                          if (isSel) {
                            e.stopPropagation();
                          }
                        }}
                        onChange={(e) => {
                          const val = e.target.value;
                          commitCoalescedSnapshot(`tb_${tb.id}`, (prev) => ({
                            ...prev,
                            addedTexts: prev.addedTexts.map((item) =>
                              item.id === tb.id ? { ...item, text: val } : item
                            ),
                          }));
                        }}
                        style={{
                          fontFamily: fontCss,
                          fontSize: `${Math.max(8, tb.fontSizePts * zoom)}px`,
                          lineHeight: 1.22,
                          color: tb.colorHex,
                          fontWeight: tb.bold ? 700 : 400,
                          fontStyle: tb.italic ? 'italic' : 'normal',
                        }}
                        className="w-full h-full p-0.5 bg-transparent resize-none focus:outline-none overflow-hidden"
                      />
                      {/* Move handle pill along top center + 4 corner resize handles when selected */}
                      {isSel && (
                        <>
                          <div
                            onPointerDown={(e) =>
                              beginItemGesture(
                                e,
                                'move',
                                'text',
                                tb.id,
                                tb.left,
                                tb.top,
                                tb.width,
                                tb.height
                              )
                            }
                            className="absolute -top-3.5 left-1/2 -translate-x-1/2 px-1.5 py-0.2 rounded-t bg-rose-600 text-white text-[9px] cursor-move whitespace-nowrap"
                          >
                            Move
                          </div>
                          <CornerResizeHandles
                            onStartResize={(e, corner) =>
                              beginItemGesture(
                                e,
                                'resize',
                                'text',
                                tb.id,
                                tb.left,
                                tb.top,
                                tb.width,
                                tb.height,
                                corner
                              )
                            }
                          />
                        </>
                      )}
                    </div>
                  );
                })}

                {/* 5. Added Images & Transparent Visual E-Signatures */}
                {currentPageImages.map((img) => {
                  const isSel = img.id === selectedItemId;
                  return (
                    <div
                      key={img.id}
                      style={{
                        left: `${img.left * 100}%`,
                        top: `${img.top * 100}%`,
                        width: `${img.width * 100}%`,
                        height: `${img.height * 100}%`,
                      }}
                      onPointerDown={(e) =>
                        beginItemGesture(
                          e,
                          'move',
                          'image',
                          img.id,
                          img.left,
                          img.top,
                          img.width,
                          img.height
                        )
                      }
                      className={`absolute z-20 cursor-move ${
                        isSel
                          ? 'ring-2 ring-rose-500'
                          : 'hover:ring-1 hover:ring-rose-400'
                      }`}
                    >
                      <img
                        src={img.imageSource}
                        alt={img.isSignature ? 'E-Signature' : 'Inserted image'}
                        draggable={false}
                        className="w-full h-full object-fill pointer-events-none"
                      />
                      {isSel && (
                        <CornerResizeHandles
                          onStartResize={(e, corner) =>
                            beginItemGesture(
                              e,
                              'resize',
                              'image',
                              img.id,
                              img.left,
                              img.top,
                              img.width,
                              img.height,
                              corner
                            )
                          }
                        />
                      )}
                    </div>
                  );
                })}

                {/* 6. Interactive Form Widget Overlays (`select` mode) */}
                {mode === 'select' &&
                  currentPageForms.map((field) => {
                    const state = present.formValues[field.widgetId] ?? {
                      textValue: field.textValue,
                      checked: field.checked,
                    };

                    return (
                      <div
                        key={field.widgetId}
                        onPointerDown={(e) => e.stopPropagation()}
                        style={{
                          left: `${field.rect.left * 100}%`,
                          top: `${field.rect.top * 100}%`,
                          width: `${field.rect.width * 100}%`,
                          height: `${field.rect.height * 100}%`,
                        }}
                        title={field.fieldName || 'Form field'}
                        className="absolute z-15 bg-sky-500/10 hover:bg-sky-500/18 ring-1 ring-sky-500/45 focus-within:ring-2 focus-within:ring-rose-500 focus-within:bg-white/95 rounded-[2px] flex items-center"
                      >
                        {field.fieldKind === 'checkbox' ? (
                          <input
                            type="checkbox"
                            disabled={field.readOnly}
                            checked={state.checked}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              commitSnapshot((prev) => ({
                                ...prev,
                                formValues: {
                                  ...prev.formValues,
                                  [field.widgetId]: {
                                    ...state,
                                    checked,
                                  },
                                },
                              }));
                            }}
                            className="w-full h-full accent-rose-600 cursor-pointer m-0"
                          />
                        ) : field.fieldKind === 'radio' ? (
                          <input
                            type="radio"
                            disabled={field.readOnly}
                            name={`pdf_radio_${field.fieldName}`}
                            checked={state.checked}
                            onChange={() => {
                              commitSnapshot((prev) => {
                                const updated = { ...prev.formValues };
                                for (const f of formFields) {
                                  if (
                                    f.fieldKind === 'radio' &&
                                    f.fieldName === field.fieldName
                                  ) {
                                    updated[f.widgetId] = {
                                      textValue: f.textValue,
                                      checked: f.widgetId === field.widgetId,
                                    };
                                  }
                                }
                                return { ...prev, formValues: updated };
                              });
                            }}
                            className="w-full h-full accent-rose-600 cursor-pointer m-0"
                          />
                        ) : field.fieldKind === 'combo' ||
                          field.fieldKind === 'list' ? (
                          <select
                            disabled={field.readOnly}
                            value={state.textValue}
                            onChange={(e) => {
                              const val = e.target.value;
                              commitSnapshot((prev) => ({
                                ...prev,
                                formValues: {
                                  ...prev.formValues,
                                  [field.widgetId]: {
                                    ...state,
                                    textValue: val,
                                  },
                                },
                              }));
                            }}
                            className="w-full h-full text-xs px-1 bg-transparent text-slate-900 focus:outline-none"
                          >
                            <option value="">—</option>
                            {field.options.map((opt) => (
                              <option key={opt} value={opt}>
                                {opt}
                              </option>
                            ))}
                          </select>
                        ) : field.fieldKind === 'multilineText' ? (
                          <textarea
                            disabled={field.readOnly}
                            value={state.textValue}
                            onChange={(e) => {
                              const val = e.target.value;
                              commitCoalescedSnapshot(
                                `form_${field.widgetId}`,
                                (prev) => ({
                                  ...prev,
                                  formValues: {
                                    ...prev.formValues,
                                    [field.widgetId]: {
                                      ...state,
                                      textValue: val,
                                    },
                                  },
                                })
                              );
                            }}
                            style={{ fontSize: `${Math.max(10, 10.5 * zoom)}px` }}
                            className="w-full h-full p-1 bg-transparent text-slate-900 resize-none focus:outline-none"
                          />
                        ) : (
                          <input
                            type="text"
                            disabled={field.readOnly}
                            value={state.textValue}
                            onChange={(e) => {
                              const val = e.target.value;
                              commitCoalescedSnapshot(
                                `form_${field.widgetId}`,
                                (prev) => ({
                                  ...prev,
                                  formValues: {
                                    ...prev.formValues,
                                    [field.widgetId]: {
                                      ...state,
                                      textValue: val,
                                    },
                                  },
                                })
                              );
                            }}
                            style={{ fontSize: `${Math.max(10, 10.5 * zoom)}px` }}
                            className="w-full h-full px-1 bg-transparent text-slate-900 focus:outline-none"
                          />
                        )}
                      </div>
                    );
                  })}

                {/* Live Rubber-Band Drag Selection Preview */}
                {draftDragBox && (
                  <div
                    style={{
                      left: `${Math.min(draftDragBox.startX, draftDragBox.curX) * 100}%`,
                      top: `${Math.min(draftDragBox.startY, draftDragBox.curY) * 100}%`,
                      width: `${Math.abs(draftDragBox.curX - draftDragBox.startX) * 100}%`,
                      height: `${Math.abs(draftDragBox.curY - draftDragBox.startY) * 100}%`,
                    }}
                    className="absolute border-2 border-dashed border-rose-500 bg-rose-500/10 pointer-events-none"
                  />
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Visual E-Signature Modal */}
      {sigModalOpen && (
        <SignatureModal
          onSelectSignature={handlePlaceSignature}
          onClose={() => setSigModalOpen(false)}
        />
      )}

      {/* Safe Recycle-Bin Replace Original Modal */}
      {confirmReplaceOpen && docInfo && (
        <ReplaceOriginalConfirmModal
          fileName={docInfo.fileName}
          onConfirm={() => void executeReplaceOriginal()}
          onCancel={() => setConfirmReplaceOpen(false)}
        />
      )}
    </div>
  );
}
