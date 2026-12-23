import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowLeft,
  Bold,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eraser,
  FilePenLine,
  FilePlus2,
  Highlighter,
  History,
  ImagePlus,
  Italic,
  LayoutPanelLeft,
  Maximize2,
  Minus,
  MousePointer,
  PenTool,
  Plus,
  Redo2,
  RotateCw,
  Save,
  Trash2,
  Type,
  Undo2,
  X,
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
  FormFieldUpdateOp,
  PdfDocumentInfo,
  PdfFormFieldInfo,
  RecoveryDraftEnvelope,
  SafeSaveError,
  SafeSaveOutcome,
} from '../../lib/types';
import { useAppStore } from '../../stores/appStore';
import { FormWidgetsOverlay } from '../common/FormWidgetsOverlay';
import { SignatureModal } from './SignatureModal';
import {
  InlinePasswordCard,
  ReplaceOriginalConfirmModal,
  SaveErrorBanner,
  SaveSuccessBanner,
} from './ToolCommon';
import { EditVectorOverlay } from './edit/EditVectorOverlay';
import { EditorThumbButton } from './edit/EditorThumbButton';
import {
  computeCornerResize,
  CornerResizeHandles,
  makeId,
  measureImageDimensions,
  rotateDataUrl90Cw,
} from './edit/geometry';
import {
  cloneClipboardOntoPage,
  extractClipboardPayload,
  findOverlaysInMarquee,
  getFontCss,
  translateSnapshotSelection,
  type OverlayClipboardPayload,
} from './edit/selectionOps';
import {
  ALL_MARKUP_TOOLS,
  COLOR_PRESETS,
  EMPTY_SNAPSHOT,
  FONT_FAMILIES,
  MARKUP_GROUPS,
  MAX_HISTORY_STEPS,
  type EditorPrimaryMode,
  type EditorSnapshot,
  type MarkupSubTool,
  type ResizeCorner,
} from './edit/types';

interface HistoryEntry {
  snapshot: EditorSnapshot;
  revision: number;
}

interface EditorHistoryState {
  past: HistoryEntry[];
  present: EditorSnapshot;
  future: HistoryEntry[];
  revision: number;
  savedRevision: number;
}

const INITIAL_HISTORY: EditorHistoryState = {
  past: [],
  present: EMPTY_SNAPSHOT,
  future: [],
  revision: 0,
  savedRevision: 0,
};

export function EditTool() {
  const queuedToolPaths = useAppStore((s) => s.queuedToolPaths);
  const queuedToolPassword = useAppStore((s) => s.queuedToolPassword);
  const navigate = useAppStore((s) => s.navigate);
  const openTool = useAppStore((s) => s.openTool);
  const setUnsavedWork = useAppStore((s) => s.setUnsavedWork);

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
  const [fitMode, setFitMode] = useState<'custom' | 'width' | 'page'>('custom');
  const [canvasViewport, setCanvasViewport] = useState({ width: 820, height: 680 });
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
  const [defaultFontSizeInput, setDefaultFontSizeInput] = useState('12');
  const [selectedFontSizeInput, setSelectedFontSizeInput] = useState('12');

  // Selection (single + multi-select), active text-edit target & modals
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [autoFocusTextId, setAutoFocusTextId] = useState<string | null>(null);
  const [sigModalOpen, setSigModalOpen] = useState(false);
  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);

  const blurActiveEditable = useCallback(() => {
    const active = document.activeElement as HTMLElement | null;
    if (
      active &&
      (active.tagName === 'INPUT' ||
        active.tagName === 'TEXTAREA' ||
        active.tagName === 'SELECT' ||
        active.isContentEditable)
    ) {
      active.blur();
    }
  }, []);

  const selectedItemId = useMemo(
    () => (selectedIds.size === 1 ? Array.from(selectedIds)[0] : null),
    [selectedIds]
  );

  const selectSingle = useCallback((id: string | null) => {
    setSelectedIds(id ? new Set([id]) : new Set());
  }, []);

  // Clipboard ref for Ctrl+C / Ctrl+V / Ctrl+D
  const clipboardRef = useRef<{
    payload: OverlayClipboardPayload;
    pasteCount: number;
  } | null>(null);

  // Undo / Redo snapshot stack with O(1) revision tracking
  const [history, setHistory] = useState<EditorHistoryState>(INITIAL_HISTORY);
  const { past, present, future } = history;
  const canvasScrollRef = useRef<HTMLDivElement | null>(null);
  const pageBitmapUrlRef = useRef<string | null>(null);
  const textareaRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());

  // Crash recovery banner
  const [pendingRecovery, setPendingRecovery] =
    useState<RecoveryDraftEnvelope | null>(null);

  // Save outcome & errors
  const [saving, setSaving] = useState(false);
  const [saveOutcome, setSaveOutcome] = useState<SafeSaveOutcome | null>(null);
  const [saveError, setSaveError] = useState<SafeSaveError | null>(null);

  // Interactive gesture tracking (drawing / marquee / dragging / resizing)
  const pageSurfaceRef = useRef<HTMLDivElement | null>(null);
  const lastTextClickRef = useRef<{
    id: string;
    at: number;
    x: number;
    y: number;
  } | null>(null);
  const [draftDragBox, setDraftDragBox] = useState<{
    kind: 'create' | 'marquee';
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
    moveIds: Set<string>;
    pointerId: number;
    captured: boolean;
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
    pushedUndo: boolean;
    preGestureSnapshot: EditorSnapshot;
  } | null>(null);

  // Measure canvas scroll container for Fit Width / Fit Page
  useEffect(() => {
    const el = canvasScrollRef.current;
    if (!el) return;
    const measure = () => {
      setCanvasViewport({
        width: Math.max(300, el.clientWidth - 48),
        height: Math.max(300, el.clientHeight - 44),
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [sidebarOpen, sourcePath]);

  // Close Markup dropdown on outside click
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
    window.addEventListener('mousedown', handlePointerDown);
    return () => window.removeEventListener('mousedown', handlePointerDown);
  }, [markupMenuOpen]);

  // Auto-focus newly created or double-clicked Add Text / Cover & Text boxes
  useEffect(() => {
    if (!autoFocusTextId) return;
    const ta = textareaRefs.current.get(autoFocusTextId);
    if (ta) {
      ta.focus();
      const end = ta.value.length;
      ta.setSelectionRange(end, end);
      setAutoFocusTextId(null);
    }
  }, [autoFocusTextId, editingTextId, present.addedTexts]);

  // Commit a discrete state transition onto the Undo stack
  const lastCoalesceRef = useRef<{ key: string; at: number } | null>(null);

  const commitSnapshot = useCallback(
    (updater: (prev: EditorSnapshot) => EditorSnapshot) => {
      lastCoalesceRef.current = null;
      setHistory((h) => ({
        past: [
          ...h.past.slice(-(MAX_HISTORY_STEPS - 1)),
          { snapshot: h.present, revision: h.revision },
        ],
        present: updater(h.present),
        future: [],
        revision: h.revision + 1,
        savedRevision: h.savedRevision,
      }));
    },
    []
  );

  // Coalesce rapid edits (typing / arrow nudging) into a single Undo checkpoint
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
          : [
              ...h.past.slice(-(MAX_HISTORY_STEPS - 1)),
              { snapshot: h.present, revision: h.revision },
            ],
        present: updater(h.present),
        future: [],
        revision: h.revision + 1,
        savedRevision: h.savedRevision,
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
        present: previous.snapshot,
        future: [{ snapshot: h.present, revision: h.revision }, ...h.future],
        revision: previous.revision,
        savedRevision: h.savedRevision,
      };
    });
  }, []);

  const handleRedo = useCallback(() => {
    setHistory((h) => {
      if (h.future.length === 0) return h;
      const next = h.future[0];
      return {
        past: [
          ...h.past.slice(-(MAX_HISTORY_STEPS - 1)),
          { snapshot: h.present, revision: h.revision },
        ],
        present: next.snapshot,
        future: h.future.slice(1),
        revision: next.revision,
        savedRevision: h.savedRevision,
      };
    });
  }, []);

  // Compute display dimensions of active page (accounting for Fit Width / Fit Page / Custom)
  const activePageMeta = docInfo?.pages[activePage] ?? {
    pageIndex: activePage,
    widthPts: 595,
    heightPts: 842,
  };

  const effectiveZoom = useMemo(() => {
    if (fitMode === 'width') {
      return Math.max(
        0.4,
        Math.min(2.6, canvasViewport.width / Math.max(1, activePageMeta.widthPts))
      );
    }
    if (fitMode === 'page') {
      return Math.max(
        0.4,
        Math.min(
          2.6,
          Math.min(
            canvasViewport.width / Math.max(1, activePageMeta.widthPts),
            canvasViewport.height / Math.max(1, activePageMeta.heightPts)
          )
        )
      );
    }
    return zoom;
  }, [fitMode, zoom, canvasViewport, activePageMeta.widthPts, activePageMeta.heightPts]);

  const effectiveZoomRef = useRef(effectiveZoom);
  effectiveZoomRef.current = effectiveZoom;

  const adjustEditorZoom = useCallback((delta: number) => {
    const next = Math.max(
      0.5,
      Math.min(2.6, Number((effectiveZoomRef.current + delta).toFixed(2)))
    );
    setFitMode('custom');
    setZoom(next);
  }, []);

  const displayWidthPx = Math.round(activePageMeta.widthPts * effectiveZoom);
  const displayHeightPx = Math.round(activePageMeta.heightPts * effectiveZoom);

  // Bind non-passive wheel listener so Ctrl+Wheel zooms only the editor canvas
  useEffect(() => {
    const el = canvasScrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        adjustEditorZoom(e.deltaY < 0 ? 0.12 : -0.12);
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [sourcePath, adjustEditorZoom]);

  // Clear in-progress gestures on blur or pointer cancel
  const cancelActivePointerGesture = useCallback(() => {
    itemGestureRef.current = null;
    setDraftDragBox(null);
    setDraftInkPoints(null);
  }, []);

  useEffect(() => {
    window.addEventListener('blur', cancelActivePointerGesture);
    return () => window.removeEventListener('blur', cancelActivePointerGesture);
  }, [cancelActivePointerGesture]);

  // Load PDF metadata, form fields, overlays & crash-recovery draft
  useEffect(() => {
    if (!sourcePath) {
      setDocInfo(null);
      setFormFields([]);
      setHistory(INITIAL_HISTORY);
      setPendingRecovery(null);
      setSelectedIds(new Set());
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

          setSelectedIds(new Set());
          setHistory({
            past: [],
            present: hydratedSnapshot,
            future: [],
            revision: 0,
            savedRevision: 0,
          });
          setMode('select');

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
          const prev = pageBitmapUrlRef.current;
          pageBitmapUrlRef.current = u;
          setPageBitmapUrl(u);
          if (prev && prev !== u) URL.revokeObjectURL(prev);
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

  useEffect(() => {
    return () => {
      if (pageBitmapUrlRef.current) {
        URL.revokeObjectURL(pageBitmapUrlRef.current);
        pageBitmapUrlRef.current = null;
      }
    };
  }, []);

  const hasUnsavedChanges = history.revision !== history.savedRevision;

  // Register unsaved edits with app-wide close/navigation guard
  useEffect(() => {
    if (hasUnsavedChanges && docInfo) {
      setUnsavedWork({
        source: 'edit',
        summary: `You have unsaved edits in "${docInfo.fileName}". Leaving now will discard them.`,
      });
    } else {
      setUnsavedWork(null);
    }
  }, [hasUnsavedChanges, docInfo, setUnsavedWork]);

  useEffect(() => {
    return () => setUnsavedWork(null);
  }, [setUnsavedWork]);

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

  // Auto-remove empty transparent Add Text boxes once deselected (keep Cover & Text masks)
  useEffect(() => {
    const emptyUnselectedIds = present.addedTexts
      .filter(
        (t) =>
          !t.coverBackgroundHex &&
          t.text.trim().length === 0 &&
          !selectedIds.has(t.id) &&
          editingTextId !== t.id
      )
      .map((t) => t.id);

    if (emptyUnselectedIds.length === 0) return;
    const dropSet = new Set(emptyUnselectedIds);
    setHistory((h) => ({
      ...h,
      present: {
        ...h.present,
        addedTexts: h.present.addedTexts.filter((t) => !dropSet.has(t.id)),
      },
    }));
  }, [selectedIds, editingTextId, present.addedTexts]);

  // Selected item lookups
  const selectedTextItem = useMemo(
    () =>
      selectedItemId
        ? present.addedTexts.find((t) => t.id === selectedItemId)
        : undefined,
    [present.addedTexts, selectedItemId]
  );
  const selectedImageItem = useMemo(
    () =>
      selectedItemId
        ? present.addedImages.find((i) => i.id === selectedItemId)
        : undefined,
    [present.addedImages, selectedItemId]
  );
  const selectedAnnotationItem = useMemo(
    () =>
      selectedItemId
        ? present.annotations.find((a) => a.id === selectedItemId)
        : undefined,
    [present.annotations, selectedItemId]
  );

  // Sync font-size draft string whenever selected text item changes
  useEffect(() => {
    if (selectedTextItem) {
      setSelectedFontSizeInput(String(Math.round(selectedTextItem.fontSizePts)));
    }
  }, [selectedTextItem?.id, selectedTextItem?.fontSizePts]);

  const deleteSelectedOverlays = useCallback(() => {
    if (selectedIds.size === 0) return;
    const toDelete = new Set(selectedIds);
    setSelectedIds(new Set());
    setEditingTextId(null);
    commitSnapshot((prev) => ({
      ...prev,
      addedTexts: prev.addedTexts.filter((t) => !toDelete.has(t.id)),
      addedImages: prev.addedImages.filter((i) => !toDelete.has(i.id)),
      annotations: prev.annotations.filter((a) => !toDelete.has(a.id)),
    }));
  }, [selectedIds, commitSnapshot]);

  const duplicateSelectedOverlays = useCallback(() => {
    const payload = extractClipboardPayload(present, selectedIds);
    if (!payload) return;
    const dx = 14 / Math.max(1, activePageMeta.widthPts);
    const dy = 14 / Math.max(1, activePageMeta.heightPts);
    const cloned = cloneClipboardOntoPage(payload, activePage, dx, dy);
    commitSnapshot((prev) => ({
      ...prev,
      addedTexts: [...prev.addedTexts, ...cloned.addedTexts],
      addedImages: [...prev.addedImages, ...cloned.addedImages],
      annotations: [...prev.annotations, ...cloned.annotations],
    }));
    setSelectedIds(cloned.newIds);
  }, [present, selectedIds, activePage, activePageMeta.widthPts, activePageMeta.heightPts, commitSnapshot]);

  // Global keyboard shortcuts inside Editor
  const saveAsCopyRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (sigModalOpen || confirmReplaceOpen) return;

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

      if (e.key === 'Escape') {
        if (markupMenuOpen) {
          e.preventDefault();
          setMarkupMenuOpen(false);
          return;
        }
        if (inEditableField && target) {
          e.preventDefault();
          setEditingTextId(null);
          target.blur();
          return;
        }
        if (selectedIds.size > 0) {
          e.preventDefault();
          setEditingTextId(null);
          setSelectedIds(new Set());
          return;
        }
        if (mode !== 'select') {
          e.preventDefault();
          setMode('select');
          return;
        }
      }

      if (inEditableField) return;

      // Press Enter on a selected text box to start typing inside it
      if (e.key === 'Enter' && selectedTextItem && !editingTextId) {
        e.preventDefault();
        setEditingTextId(selectedTextItem.id);
        setAutoFocusTextId(selectedTextItem.id);
        return;
      }

      if (e.ctrlKey || e.metaKey) {
        const k = e.key.toLowerCase();
        if (k === 'z' && !e.shiftKey) {
          e.preventDefault();
          handleUndo();
          return;
        }
        if (k === 'y' || (k === 'z' && e.shiftKey)) {
          e.preventDefault();
          handleRedo();
          return;
        }
        if (k === 'c' && selectedIds.size > 0) {
          const payload = extractClipboardPayload(present, selectedIds);
          if (payload) {
            e.preventDefault();
            clipboardRef.current = { payload, pasteCount: 0 };
          }
          return;
        }
        if (k === 'v' && clipboardRef.current) {
          e.preventDefault();
          clipboardRef.current.pasteCount += 1;
          const mult = clipboardRef.current.pasteCount;
          const dx = (14 * mult) / Math.max(1, activePageMeta.widthPts);
          const dy = (14 * mult) / Math.max(1, activePageMeta.heightPts);
          const cloned = cloneClipboardOntoPage(
            clipboardRef.current.payload,
            activePage,
            dx,
            dy
          );
          commitSnapshot((prev) => ({
            ...prev,
            addedTexts: [...prev.addedTexts, ...cloned.addedTexts],
            addedImages: [...prev.addedImages, ...cloned.addedImages],
            annotations: [...prev.annotations, ...cloned.annotations],
          }));
          setSelectedIds(cloned.newIds);
          return;
        }
        if (k === 'd' && selectedIds.size > 0) {
          e.preventDefault();
          duplicateSelectedOverlays();
          return;
        }
      }

      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedIds.size > 0) {
        e.preventDefault();
        deleteSelectedOverlays();
        return;
      }

      // Arrow-key nudging (1pt default, 10pt with Shift)
      if (
        selectedIds.size > 0 &&
        (e.key === 'ArrowUp' ||
          e.key === 'ArrowDown' ||
          e.key === 'ArrowLeft' ||
          e.key === 'ArrowRight')
      ) {
        e.preventDefault();
        const stepPts = e.shiftKey ? 10 : 1;
        const dx =
          e.key === 'ArrowLeft'
            ? -stepPts / Math.max(1, activePageMeta.widthPts)
            : e.key === 'ArrowRight'
              ? stepPts / Math.max(1, activePageMeta.widthPts)
              : 0;
        const dy =
          e.key === 'ArrowUp'
            ? -stepPts / Math.max(1, activePageMeta.heightPts)
            : e.key === 'ArrowDown'
              ? stepPts / Math.max(1, activePageMeta.heightPts)
              : 0;
        const idsSnapshot = new Set(selectedIds);
        commitCoalescedSnapshot(`nudge_${Array.from(idsSnapshot).sort().join(',')}`, (prev) =>
          translateSnapshotSelection(prev, idsSnapshot, dx, dy)
        );
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    sigModalOpen,
    confirmReplaceOpen,
    markupMenuOpen,
    selectedIds,
    selectedTextItem,
    editingTextId,
    mode,
    present,
    activePage,
    activePageMeta.widthPts,
    activePageMeta.heightPts,
    handleUndo,
    handleRedo,
    commitSnapshot,
    commitCoalescedSnapshot,
    deleteSelectedOverlays,
    duplicateSelectedOverlays,
  ]);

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

  const handleSurfacePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (e.target !== e.currentTarget) return;

    const pt = getNormalizedPoint(e.clientX, e.clientY);
    if (!pt) return;

    blurActiveEditable();
    setEditingTextId(null);

    if (!e.shiftKey) {
      setSelectedIds(new Set());
    }

    e.currentTarget.setPointerCapture(e.pointerId);

    if (mode === 'select') {
      setDraftDragBox({
        kind: 'marquee',
        startX: pt.x,
        startY: pt.y,
        curX: pt.x,
        curY: pt.y,
      });
      return;
    }

    if (mode === 'markup' && markupTool === 'pen') {
      setDraftInkPoints([[pt.x, pt.y]]);
      return;
    }

    setDraftDragBox({
      kind: 'create',
      startX: pt.x,
      startY: pt.y,
      curX: pt.x,
      curY: pt.y,
    });
  };

  const handleSurfacePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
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

      if (!g.captured) {
        g.captured = true;
        try {
          el.setPointerCapture(g.pointerId);
        } catch {
          // Ignore if pointer already released
        }
      }

      const shouldPushUndo = !g.pushedUndo;
      if (shouldPushUndo) {
        g.pushedUndo = true;
      }

      setHistory((h) => {
        const nextPresent: EditorSnapshot = (() => {
          // Group move (single or multi-select)
          if (g.kind === 'move') {
            return translateSnapshotSelection(
              g.preGestureSnapshot,
              g.moveIds,
              dx,
              dy
            );
          }

          const prev = g.preGestureSnapshot;

          if (g.targetType === 'shape') {
            const sx = g.origStartX ?? 0;
            const sy = g.origStartY ?? 0;
            const ex = g.origEndX ?? 0;
            const ey = g.origEndY ?? 0;
            return {
              ...prev,
              annotations: prev.annotations.map((ann) => {
                if (ann.id !== g.itemId || ann.kind !== 'shape') return ann;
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
              }),
            };
          }

          const minW = g.targetType === 'textMarkup' ? 0.015 : 0.03;
          const minH = g.targetType === 'textMarkup' ? 0.01 : 0.02;
          const box = computeCornerResize(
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
          );

          if (g.targetType === 'text') {
            return {
              ...prev,
              addedTexts: prev.addedTexts.map((t) =>
                t.id === g.itemId
                  ? {
                      ...t,
                      left: box.left,
                      top: box.top,
                      width: box.width,
                      height: box.height,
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
                      left: box.left,
                      top: box.top,
                      width: box.width,
                      height: box.height,
                    }
                  : img
              ),
            };
          }
          return {
            ...prev,
            annotations: prev.annotations.map((ann) =>
              ann.id === g.itemId && ann.kind === 'textMarkup'
                ? {
                    ...ann,
                    left: box.left,
                    top: box.top,
                    width: box.width,
                    height: box.height,
                  }
                : ann
            ),
          };
        })();

        return {
          past: shouldPushUndo
            ? [
                ...h.past.slice(-(MAX_HISTORY_STEPS - 1)),
                { snapshot: g.preGestureSnapshot, revision: h.revision },
              ]
            : h.past,
          present: nextPresent,
          future: shouldPushUndo ? [] : h.future,
          revision: h.revision + 1,
          savedRevision: h.savedRevision,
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

    if (box.kind === 'marquee') {
      if (rawW > 0.008 || rawH > 0.008) {
        const hits = findOverlaysInMarquee(present, activePage, {
          left,
          top,
          right: left + rawW,
          bottom: top + rawH,
        });
        setSelectedIds(hits);
      }
      return;
    }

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
            text: '',
            fontFamily: defaultFontFamily,
            fontSizePts: defaultFontSize,
            colorHex: activeColor,
            bold: false,
            italic: false,
            align: null,
            coverBackgroundHex: null,
          },
        ],
      }));
      selectSingle(id);
      setEditingTextId(id);
      setAutoFocusTextId(id);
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
            align: null,
            coverBackgroundHex: sampledBg,
          },
        ],
      }));
      selectSingle(id);
      setEditingTextId(id);
      setAutoFocusTextId(id);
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
        selectSingle(id);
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
        selectSingle(id);
      }
    }
  };

  const resolveSelectionForPointerDown = (
    e: React.PointerEvent,
    itemId: string,
    kind: 'move' | 'resize' | 'shapeStart' | 'shapeEnd'
  ): { nextSelected: Set<string>; cancelledByShiftToggle: boolean } => {
    blurActiveEditable();
    setEditingTextId(null);

    if (kind === 'move' && e.shiftKey) {
      const next = new Set(selectedIds);
      if (next.has(itemId)) {
        next.delete(itemId);
        setSelectedIds(next);
        return { nextSelected: next, cancelledByShiftToggle: true };
      }
      next.add(itemId);
      setSelectedIds(next);
      return { nextSelected: next, cancelledByShiftToggle: false };
    }
    if (kind === 'move' && selectedIds.has(itemId)) {
      return { nextSelected: new Set(selectedIds), cancelledByShiftToggle: false };
    }
    const single = new Set([itemId]);
    setSelectedIds(single);
    return { nextSelected: single, cancelledByShiftToggle: false };
  };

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
    const { nextSelected, cancelledByShiftToggle } =
      resolveSelectionForPointerDown(e, itemId, kind);
    if (cancelledByShiftToggle) return;
    itemGestureRef.current = {
      kind,
      corner,
      targetType,
      itemId,
      moveIds: nextSelected,
      pointerId: e.pointerId,
      captured: false,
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
    const { nextSelected, cancelledByShiftToggle } =
      resolveSelectionForPointerDown(e, itemId, kind);
    if (cancelledByShiftToggle) return;
    const minX = Math.min(origStartX, origEndX);
    const minY = Math.min(origStartY, origEndY);
    itemGestureRef.current = {
      kind,
      corner,
      targetType: 'shape',
      itemId,
      moveIds: nextSelected,
      pointerId: e.pointerId,
      captured: false,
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

  const beginInkGesture = (
    e: React.PointerEvent,
    itemId: string,
    _origPoints: [number, number][]
  ) => {
    e.stopPropagation();
    const { nextSelected, cancelledByShiftToggle } =
      resolveSelectionForPointerDown(e, itemId, 'move');
    if (cancelledByShiftToggle) return;
    itemGestureRef.current = {
      kind: 'move',
      targetType: 'freehandInk',
      itemId,
      moveIds: nextSelected,
      pointerId: e.pointerId,
      captured: false,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origLeft: 0,
      origTop: 0,
      origWidth: 0,
      origHeight: 0,
      pushedUndo: false,
      preGestureSnapshot: present,
    };
  };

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
    selectSingle(id);
    setMode('select');
  };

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
      selectSingle(id);
      setMode('select');
    } catch (err) {
      setSaveError(normalizeSaveError(err));
    }
  };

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
      setHistory((h) => ({ ...h, savedRevision: h.revision }));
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
      setHistory((h) => ({ ...h, savedRevision: h.revision }));
      await clearRecoveryDraft(sourcePath);
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setSaveError(normalizeSaveError(err));
    } finally {
      setSaving(false);
    }
  };

  const handlePickPdf = async () => {
    const picked = await pickPdfFiles(false);
    if (picked[0]) {
      openTool('edit', [picked[0]]);
    }
  };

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
  const totalPages = docInfo?.pages.length ?? 0;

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
      <div className="px-3.5 py-2 bg-white dark:bg-zinc-900 border-b border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2 shrink-0">
        {/* Left: Back, Sidebar toggle, Filename, Page stepper, Undo/Redo */}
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
            aria-label="Toggle page thumbnails"
            aria-expanded={sidebarOpen}
            className={`p-1.5 rounded-lg transition-colors ${
              sidebarOpen
                ? 'bg-slate-200/80 dark:bg-zinc-800 text-slate-900 dark:text-zinc-100'
                : 'text-slate-500 hover:bg-slate-100 dark:hover:bg-zinc-800'
            }`}
            title="Toggle page thumbnails"
          >
            <LayoutPanelLeft className="w-4 h-4" />
          </button>

          <span
            className="text-xs font-semibold text-slate-800 dark:text-zinc-100 truncate max-w-[130px] lg:max-w-[200px] px-1"
            title={docInfo?.fileName}
          >
            {docInfo?.fileName ?? 'Loading...'}
          </span>

          {totalPages > 1 && (
            <div className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-lg bg-slate-100 dark:bg-zinc-800 text-[11px] shrink-0">
              <button
                type="button"
                disabled={activePage <= 0}
                onClick={() => {
                  setActivePage((p) => Math.max(0, p - 1));
                  setSelectedIds(new Set());
                }}
                aria-label="Previous page"
                title="Previous page"
                className="p-0.5 rounded hover:text-rose-600 disabled:opacity-35"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <span className="tabular-nums font-medium px-0.5 text-slate-700 dark:text-zinc-200">
                {activePage + 1}/{totalPages}
              </span>
              <button
                type="button"
                disabled={activePage >= totalPages - 1}
                onClick={() => {
                  setActivePage((p) => Math.min(totalPages - 1, p + 1));
                  setSelectedIds(new Set());
                }}
                aria-label="Next page"
                title="Next page"
                className="p-0.5 rounded hover:text-rose-600 disabled:opacity-35"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <div className="h-4 w-px bg-slate-200 dark:bg-zinc-800 mx-0.5" />

          <button
            type="button"
            disabled={past.length === 0}
            onClick={handleUndo}
            aria-label="Undo"
            title="Undo (Ctrl+Z)"
            className="p-1.5 rounded-lg text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35"
          >
            <Undo2 className="w-4 h-4" />
          </button>
          <button
            type="button"
            disabled={future.length === 0}
            onClick={handleRedo}
            aria-label="Redo"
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
                Select
                {formFields.length > 0 ? ` / Forms (${formFields.length})` : ''}
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMode('addText');
                setSelectedIds(new Set());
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
                setSelectedIds(new Set());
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
              aria-label="Insert local image"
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
                    aria-haspopup="menu"
                    aria-expanded={markupMenuOpen}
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
                <div
                  role="menu"
                  aria-label="Markup tools"
                  className="absolute right-0 top-full mt-1.5 w-48 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-xl py-1.5 z-50"
                >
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
                            role="menuitem"
                            onClick={() => {
                              setMode('markup');
                              setMarkupTool(item.id);
                              setSelectedIds(new Set());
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

        {/* Right: Always-visible Zoom + Fit + Replace + Save as Copy */}
        <div className="flex items-center gap-1.5">
          <div className="flex items-center gap-0.5 bg-slate-100 dark:bg-zinc-800 rounded-lg px-1 py-0.5 text-xs">
            <button
              type="button"
              onClick={() => adjustEditorZoom(-0.15)}
              aria-label="Zoom out"
              className="p-1 rounded hover:bg-white dark:hover:bg-zinc-700"
              title="Zoom out"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() =>
                setFitMode((m) => (m === 'width' ? 'page' : 'width'))
              }
              title="Toggle Fit Width / Fit Page"
              className="px-1.5 py-0.5 rounded hover:bg-white dark:hover:bg-zinc-700 tabular-nums text-[11px] font-medium text-slate-700 dark:text-zinc-200 inline-flex items-center gap-1"
            >
              <Maximize2 className="w-3 h-3" />
              <span>
                {fitMode === 'width'
                  ? 'Fit W'
                  : fitMode === 'page'
                    ? 'Fit P'
                    : `${Math.round(effectiveZoom * 100)}%`}
              </span>
            </button>
            <button
              type="button"
              onClick={() => adjustEditorZoom(0.15)}
              aria-label="Zoom in"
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

      {/* Fixed-Height Single-Row Contextual Sub-Toolbar */}
      {docInfo && !docInfo.needsPassword && !docInfo.errorMessage && (
        <div className="h-10 px-4 bg-slate-50 dark:bg-zinc-900/75 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-3 text-xs shrink-0 overflow-x-auto">
          <div className="flex items-center gap-2 whitespace-nowrap min-w-0">
            {selectedIds.size > 1 ? (
              /* Multi-Selection Inspector */
              <div className="flex items-center gap-2">
                <span className="font-semibold text-slate-800 dark:text-zinc-100">
                  {selectedIds.size} items selected
                </span>
                <span className="text-[11px] text-slate-500 dark:text-zinc-400">
                  Drag or use arrow keys to move together
                </span>
                <button
                  type="button"
                  onClick={duplicateSelectedOverlays}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200"
                  title="Duplicate selected items (Ctrl+D)"
                >
                  <Copy className="w-3 h-3" />
                  <span>Duplicate</span>
                </button>
                <button
                  type="button"
                  onClick={deleteSelectedOverlays}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-rose-500/10 text-rose-600 hover:bg-rose-500/20"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Delete ({selectedIds.size})</span>
                </button>
              </div>
            ) : selectedTextItem ? (
              /* Selected Text Box Inspector */
              <div className="flex items-center gap-1.5">
                <select
                  aria-label="Font family"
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
                  aria-label="Font size in points"
                  min={6}
                  max={96}
                  value={selectedFontSizeInput}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setSelectedFontSizeInput(raw);
                    const parsed = Number(raw);
                    if (Number.isFinite(parsed) && parsed >= 6 && parsed <= 96) {
                      commitCoalescedSnapshot(
                        `fs_${selectedTextItem.id}`,
                        (prev) => ({
                          ...prev,
                          addedTexts: prev.addedTexts.map((t) =>
                            t.id === selectedTextItem.id
                              ? { ...t, fontSizePts: parsed }
                              : t
                          ),
                        })
                      );
                    }
                  }}
                  onBlur={() => {
                    const parsed = Number(selectedFontSizeInput);
                    const clamped = Number.isFinite(parsed) && parsed > 0
                      ? Math.max(6, Math.min(96, Math.round(parsed)))
                      : Math.round(selectedTextItem.fontSizePts);
                    setSelectedFontSizeInput(String(clamped));
                    if (clamped !== selectedTextItem.fontSizePts) {
                      commitSnapshot((prev) => ({
                        ...prev,
                        addedTexts: prev.addedTexts.map((t) =>
                          t.id === selectedTextItem.id
                            ? { ...t, fontSizePts: clamped }
                            : t
                        ),
                      }));
                    }
                  }}
                  className="w-14 px-1.5 py-0.5 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700"
                />

                <button
                  type="button"
                  aria-label="Bold"
                  aria-pressed={selectedTextItem.bold}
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
                  aria-label="Italic"
                  aria-pressed={selectedTextItem.italic}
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

                {/* Left / Center / Right Text Alignment */}
                <div className="inline-flex items-center rounded border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 overflow-hidden">
                  {(
                    [
                      ['left', 'Align left', AlignLeft],
                      ['center', 'Align center', AlignCenter],
                      ['right', 'Align right', AlignRight],
                    ] as const
                  ).map(([alignVal, label, Icon]) => {
                    const active = selectedTextItem.align === alignVal;
                    return (
                      <button
                        key={alignVal}
                        type="button"
                        aria-label={label}
                        aria-pressed={active}
                        title={label}
                        onClick={() =>
                          commitSnapshot((prev) => ({
                            ...prev,
                            addedTexts: prev.addedTexts.map((t) =>
                              t.id === selectedTextItem.id
                                ? { ...t, align: active ? null : alignVal }
                                : t
                            ),
                          }))
                        }
                        className={`p-1 ${
                          active
                            ? 'bg-rose-600 text-white'
                            : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-700'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" />
                      </button>
                    );
                  })}
                </div>

                <input
                  type="color"
                  aria-label="Text color"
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
                      aria-label="Cover background color"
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
                  onClick={duplicateSelectedOverlays}
                  aria-label="Duplicate text box"
                  title="Duplicate (Ctrl+D)"
                  className="p-1 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300"
                >
                  <Copy className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={deleteSelectedOverlays}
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
                  onClick={duplicateSelectedOverlays}
                  title="Duplicate (Ctrl+D)"
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700"
                >
                  <Copy className="w-3 h-3" />
                  <span>Duplicate</span>
                </button>
                <button
                  type="button"
                  onClick={deleteSelectedOverlays}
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
                        aria-label={`Set color ${hex}`}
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

                {/* Shape Fill Color Toggle for Boxes & Circles */}
                {selectedAnnotationItem.kind === 'shape' &&
                  (selectedAnnotationItem.shapeType === 'rectangle' ||
                    selectedAnnotationItem.shapeType === 'ellipse') && (
                    <div className="inline-flex items-center gap-1 pl-2 border-l border-slate-200 dark:border-zinc-700 text-[11px] text-slate-600 dark:text-zinc-300">
                      <span>Fill:</span>
                      {selectedAnnotationItem.fillColorHex ? (
                        <>
                          <input
                            type="color"
                            aria-label="Shape fill color"
                            value={selectedAnnotationItem.fillColorHex}
                            onChange={(e) => {
                              const hex = e.target.value;
                              const id = selectedAnnotationItem.id;
                              commitSnapshot((prev) => ({
                                ...prev,
                                annotations: prev.annotations.map((a) =>
                                  a.id === id && a.kind === 'shape'
                                    ? { ...a, fillColorHex: hex }
                                    : a
                                ),
                              }));
                            }}
                            className="w-5 h-5 rounded cursor-pointer border-0 bg-transparent"
                          />
                          <button
                            type="button"
                            aria-label="Clear shape fill"
                            title="Remove fill"
                            onClick={() => {
                              const id = selectedAnnotationItem.id;
                              commitSnapshot((prev) => ({
                                ...prev,
                                annotations: prev.annotations.map((a) =>
                                  a.id === id && a.kind === 'shape'
                                    ? { ...a, fillColorHex: null }
                                    : a
                                ),
                              }));
                            }}
                            className="p-0.5 rounded text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            const id = selectedAnnotationItem.id;
                            commitSnapshot((prev) => ({
                              ...prev,
                              annotations: prev.annotations.map((a) =>
                                a.id === id && a.kind === 'shape'
                                  ? { ...a, fillColorHex: '#FEF08A' }
                                  : a
                              ),
                            }));
                          }}
                          className="px-1.5 py-0.5 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-[11px] hover:border-rose-500/60"
                        >
                          Add fill
                        </button>
                      )}
                    </div>
                  )}

                {(selectedAnnotationItem.kind === 'freehandInk' ||
                  selectedAnnotationItem.kind === 'shape') && (
                  <label className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                    <span>Width:</span>
                    <select
                      aria-label="Stroke width"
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
                  onClick={duplicateSelectedOverlays}
                  aria-label="Duplicate item"
                  title="Duplicate (Ctrl+D)"
                  className="p-1 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300"
                >
                  <Copy className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={deleteSelectedOverlays}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-rose-500/10 text-rose-600 hover:bg-rose-500/20"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Delete</span>
                </button>
              </div>
            ) : mode === 'select' ? (
              <span className="text-[11px] text-slate-600 dark:text-zinc-300">
                {formFields.length > 0
                  ? 'Click or drag to select items, or click a form field to fill it.'
                  : 'Click or drag to select inserted items. Shift+Click selects multiple.'}
              </span>
            ) : mode === 'addText' || mode === 'coverText' ? (
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-slate-500 hidden sm:inline">
                  {mode === 'coverText'
                    ? 'Drag over text to cover and replace:'
                    : 'Click or drag on page to add text:'}
                </span>
                <select
                  aria-label="Default font family"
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
                  aria-label="Default font size in points"
                  min={6}
                  max={96}
                  value={defaultFontSizeInput}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setDefaultFontSizeInput(raw);
                    const parsed = Number(raw);
                    if (Number.isFinite(parsed) && parsed >= 6 && parsed <= 96) {
                      setDefaultFontSize(parsed);
                    }
                  }}
                  onBlur={() => {
                    const parsed = Number(defaultFontSizeInput);
                    const clamped =
                      Number.isFinite(parsed) && parsed > 0
                        ? Math.max(6, Math.min(96, Math.round(parsed)))
                        : defaultFontSize;
                    setDefaultFontSize(clamped);
                    setDefaultFontSizeInput(String(clamped));
                  }}
                  className="w-14 px-2 py-0.5 rounded-md bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-xs"
                  title="Font size (pt)"
                />
                <div className="flex items-center gap-1">
                  {COLOR_PRESETS.slice(0, 5).map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      aria-label={`Select text color ${hex}`}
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
                      aria-label={`Select markup color ${hex}`}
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
                      aria-label="Default stroke width"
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
                    setSelectedIds(new Set());
                  }}
                />
              ))}
            </aside>
          )}

        {/* Scrollable Canvas Area */}
        <div ref={canvasScrollRef} className="flex-1 overflow-auto p-5">
          <div className="max-w-5xl mx-auto">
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

            <SaveSuccessBanner
              outcome={saveOutcome}
              currentTool="edit"
              onDismiss={() => setSaveOutcome(null)}
            />
            <SaveErrorBanner
              error={saveError}
              onRetryReplace={() => void executeReplaceOriginal()}
              onFallbackSaveCopy={() => void handleSaveAsCopy()}
              onDismiss={() => setSaveError(null)}
            />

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

                <EditVectorOverlay
                  activePage={activePage}
                  currentPageAnnotations={currentPageAnnotations}
                  selectedIds={selectedIds}
                  selectedAnnotationItem={selectedAnnotationItem}
                  draftInkPoints={draftInkPoints}
                  markupColor={markupColor}
                  strokeWidthPts={strokeWidthPts}
                  beginInkGesture={beginInkGesture}
                  beginShapeGesture={beginShapeGesture}
                  beginItemGesture={beginItemGesture}
                />

                {/* Added Text & Cover-and-Text Boxes */}
                {currentPageTexts.map((tb) => {
                  const isSel = selectedIds.has(tb.id);
                  const isSingleSel = isSel && selectedIds.size === 1;
                  const isEditingThis = editingTextId === tb.id;
                  const fontCss = getFontCss(tb.fontFamily);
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
                      onPointerDown={(e) => {
                        if (isEditingThis) return;
                        if (e.button === 0 && !e.shiftKey) {
                          const now = performance.now();
                          const prev = lastTextClickRef.current;
                          if (
                            prev &&
                            prev.id === tb.id &&
                            now - prev.at < 420 &&
                            Math.hypot(e.clientX - prev.x, e.clientY - prev.y) <
                              8
                          ) {
                            e.stopPropagation();
                            e.preventDefault();
                            lastTextClickRef.current = null;
                            itemGestureRef.current = null;
                            selectSingle(tb.id);
                            setEditingTextId(tb.id);
                            setAutoFocusTextId(tb.id);
                            return;
                          }
                          lastTextClickRef.current = {
                            id: tb.id,
                            at: now,
                            x: e.clientX,
                            y: e.clientY,
                          };
                        }
                        beginItemGesture(
                          e,
                          'move',
                          'text',
                          tb.id,
                          tb.left,
                          tb.top,
                          tb.width,
                          tb.height
                        );
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        itemGestureRef.current = null;
                        selectSingle(tb.id);
                        setEditingTextId(tb.id);
                        setAutoFocusTextId(tb.id);
                      }}
                      className={`absolute group ${
                        isSel || isEditingThis ? 'z-30' : 'z-20'
                      } ${
                        isEditingThis ? 'cursor-text' : 'cursor-move'
                      } ${
                        isSel
                          ? 'ring-2 ring-rose-500'
                          : 'ring-1 ring-dashed ring-slate-400/60 hover:ring-rose-400'
                      }`}
                    >
                      <textarea
                        ref={(el) => {
                          if (el) textareaRefs.current.set(tb.id, el);
                          else textareaRefs.current.delete(tb.id);
                        }}
                        dir="auto"
                        readOnly={!isEditingThis}
                        tabIndex={isEditingThis ? 0 : -1}
                        value={tb.text}
                        placeholder={
                          isEditingThis
                            ? tb.coverBackgroundHex
                              ? 'Type over covered area...'
                              : 'Type text...'
                            : ''
                        }
                        onPointerDown={(e) => {
                          if (isEditingThis) {
                            e.stopPropagation();
                          }
                        }}
                        onBlur={() => {
                          setEditingTextId((cur) => (cur === tb.id ? null : cur));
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
                          fontSize: `${Math.max(8, tb.fontSizePts * effectiveZoom)}px`,
                          lineHeight: 1.22,
                          color: tb.colorHex,
                          fontWeight: tb.bold ? 700 : 400,
                          fontStyle: tb.italic ? 'italic' : 'normal',
                          textAlign: tb.align ?? undefined,
                        }}
                        className={`w-full h-full p-0.5 bg-transparent resize-none focus:outline-none overflow-hidden ${
                          isEditingThis
                            ? 'pointer-events-auto cursor-text select-text'
                            : 'pointer-events-none select-none'
                        }`}
                      />
                      {isSingleSel && (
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

                {/* Added Images & Transparent Visual E-Signatures */}
                {currentPageImages.map((img) => {
                  const isSel = selectedIds.has(img.id);
                  const isSingleSel = isSel && selectedIds.size === 1;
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
                      {isSingleSel && (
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

                {/* Interactive Form Widget Overlays (`select` mode) */}
                {mode === 'select' && (
                  <FormWidgetsOverlay
                    fields={currentPageForms}
                    formValues={present.formValues}
                    radioNamePrefix="pdf_radio"
                    fontSizePx={Math.max(10, 10.5 * effectiveZoom)}
                    stopPointerPropagation
                    onUpdateField={(field, next, coalesce) => {
                      if (field.fieldKind === 'radio') {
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
                      } else if (coalesce) {
                        commitCoalescedSnapshot(
                          `form_${field.widgetId}`,
                          (prev) => ({
                            ...prev,
                            formValues: {
                              ...prev.formValues,
                              [field.widgetId]: next,
                            },
                          })
                        );
                      } else {
                        commitSnapshot((prev) => ({
                          ...prev,
                          formValues: {
                            ...prev.formValues,
                            [field.widgetId]: next,
                          },
                        }));
                      }
                    }}
                  />
                )}

                {/* Live Rubber-Band Drag Creation or Multi-Select Marquee Preview */}
                {draftDragBox && (
                  <div
                    style={{
                      left: `${Math.min(draftDragBox.startX, draftDragBox.curX) * 100}%`,
                      top: `${Math.min(draftDragBox.startY, draftDragBox.curY) * 100}%`,
                      width: `${Math.abs(draftDragBox.curX - draftDragBox.startX) * 100}%`,
                      height: `${Math.abs(draftDragBox.curY - draftDragBox.startY) * 100}%`,
                    }}
                    className={`absolute border-2 pointer-events-none z-30 ${
                      draftDragBox.kind === 'marquee'
                        ? 'border-sky-500 bg-sky-500/15'
                        : 'border-dashed border-rose-500 bg-rose-500/10'
                    }`}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {sigModalOpen && (
        <SignatureModal
          onSelectSignature={handlePlaceSignature}
          onClose={() => setSigModalOpen(false)}
        />
      )}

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
