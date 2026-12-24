import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  FilePenLine,
  FilePlus2,
  History,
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
import { EditInspectorBar } from './edit/EditInspectorBar';
import { EditToolbar } from './edit/EditToolbar';
import { EditVectorOverlay } from './edit/EditVectorOverlay';
import { EditorThumbButton } from './edit/EditorThumbButton';
import {
  computeCornerResize,
  CornerResizeHandles,
  makeId,
  measureImageDimensions,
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
  EMPTY_SNAPSHOT,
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
  const nextRevisionRef = useRef<number>(1);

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
        revision: nextRevisionRef.current++,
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
        revision: nextRevisionRef.current++,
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

  // Reset document-scoped state whenever switching to a different source PDF
  const lastResetSourcePathRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastResetSourcePathRef.current !== sourcePath) {
      lastResetSourcePathRef.current = sourcePath;
      setSaveOutcome(null);
      setPendingRecovery(null);
      setFlattenForms(false);
      setActivePage(0);
      if (pageBitmapUrlRef.current) {
        URL.revokeObjectURL(pageBitmapUrlRef.current);
        pageBitmapUrlRef.current = null;
      }
      setPageBitmapUrl(null);
    }
  }, [sourcePath]);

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
    setPendingRecovery(null);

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
    setHistory((h) => {
      const cleanedTexts = h.present.addedTexts.filter(
        (t) => !dropSet.has(t.id)
      );
      const lastPast = h.past[h.past.length - 1];
      // If the empty text box was just created and immediately abandoned, pop that no-op step
      // so `hasUnsavedChanges` does not stay stuck dirty.
      if (
        lastPast &&
        h.future.length === 0 &&
        lastPast.snapshot.addedTexts.length === cleanedTexts.length &&
        lastPast.snapshot.addedImages === h.present.addedImages &&
        lastPast.snapshot.annotations === h.present.annotations &&
        lastPast.snapshot.formValues === h.present.formValues &&
        lastPast.snapshot.addedTexts.every(
          (item, i) => item.id === cleanedTexts[i].id && item.text === cleanedTexts[i].text
        )
      ) {
        return {
          past: h.past.slice(0, -1),
          present: lastPast.snapshot,
          future: [],
          revision: lastPast.revision,
          savedRevision: h.savedRevision,
        };
      }
      return {
        ...h,
        present: {
          ...h.present,
          addedTexts: cleanedTexts,
        },
      };
    });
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
      if (
        sigModalOpen ||
        confirmReplaceOpen ||
        document.querySelector('[role="dialog"][aria-modal="true"]')
      ) {
        return;
      }

      const target = e.target as HTMLElement | null;
      const inEditableField =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
      const k = e.key.toLowerCase();

      if (mod && (e.code === 'KeyS' || k === 's')) {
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

      if (mod) {
        if ((e.code === 'KeyZ' || k === 'z') && !e.shiftKey) {
          e.preventDefault();
          handleUndo();
          return;
        }
        if (
          e.code === 'KeyY' ||
          k === 'y' ||
          ((e.code === 'KeyZ' || k === 'z') && e.shiftKey)
        ) {
          e.preventDefault();
          handleRedo();
          return;
        }
        if ((e.code === 'KeyC' || k === 'c') && selectedIds.size > 0) {
          const payload = extractClipboardPayload(present, selectedIds);
          if (payload) {
            e.preventDefault();
            clipboardRef.current = { payload, pasteCount: 0 };
          }
          return;
        }
        if ((e.code === 'KeyV' || k === 'v') && clipboardRef.current) {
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
        if ((e.code === 'KeyD' || k === 'd') && selectedIds.size > 0) {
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
          revision: nextRevisionRef.current++,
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
    if (
      !sourcePath ||
      saving ||
      !docInfo ||
      docInfo.needsPassword ||
      Boolean(docInfo.errorMessage)
    ) {
      return;
    }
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
      <EditToolbar
        docInfo={docInfo}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        activePage={activePage}
        totalPages={totalPages}
        onPrevPage={() => {
          setActivePage((p) => Math.max(0, p - 1));
          setSelectedIds(new Set());
        }}
        onNextPage={() => {
          setActivePage((p) => Math.min(totalPages - 1, p + 1));
          setSelectedIds(new Set());
        }}
        canUndo={past.length > 0}
        canRedo={future.length > 0}
        onUndo={handleUndo}
        onRedo={handleRedo}
        mode={mode}
        onSelectMode={(nextMode) => {
          setMode(nextMode);
          if (nextMode !== 'select') setSelectedIds(new Set());
        }}
        formFieldCount={formFields.length}
        onOpenSignatureModal={() => setSigModalOpen(true)}
        onInsertLocalImage={handleInsertLocalImage}
        markupTool={markupTool}
        markupMenuOpen={markupMenuOpen}
        onToggleMarkupMenu={() => setMarkupMenuOpen((open) => !open)}
        onChooseMarkupTool={(tool) => {
          setMode('markup');
          setMarkupTool(tool);
          setSelectedIds(new Set());
          setMarkupMenuOpen(false);
        }}
        markupMenuRef={markupMenuRef}
        fitMode={fitMode}
        effectiveZoom={effectiveZoom}
        onZoomDelta={adjustEditorZoom}
        onToggleFitMode={() =>
          setFitMode((m) => (m === 'width' ? 'page' : 'width'))
        }
        saving={saving}
        onConfirmReplace={() => setConfirmReplaceOpen(true)}
        onSaveAsCopy={handleSaveAsCopy}
        onBackToTools={() => navigate('hub')}
      />

      {/* Fixed-Height Single-Row Contextual Sub-Toolbar */}
      {docInfo && !docInfo.needsPassword && !docInfo.errorMessage && (
        <EditInspectorBar
          selectedCount={selectedIds.size}
          selectedTextItem={selectedTextItem ?? null}
          selectedImageItem={selectedImageItem ?? null}
          selectedAnnotationItem={selectedAnnotationItem ?? null}
          activePageWidthPts={activePageMeta.widthPts}
          activePageHeightPts={activePageMeta.heightPts}
          mode={mode}
          formFieldCount={formFields.length}
          selectedFontSizeInput={selectedFontSizeInput}
          onSelectedFontSizeInputChange={setSelectedFontSizeInput}
          defaultFontFamily={defaultFontFamily}
          onDefaultFontFamilyChange={setDefaultFontFamily}
          defaultFontSize={defaultFontSize}
          defaultFontSizeInput={defaultFontSizeInput}
          onDefaultFontSizeChange={setDefaultFontSize}
          onDefaultFontSizeInputChange={setDefaultFontSizeInput}
          activeColor={activeColor}
          onActiveColorChange={setActiveColor}
          markupTool={markupTool}
          markupColor={markupColor}
          onMarkupColorChange={setMarkupColor}
          strokeWidthPts={strokeWidthPts}
          onStrokeWidthPtsChange={setStrokeWidthPts}
          flattenForms={flattenForms}
          onFlattenFormsChange={setFlattenForms}
          commitSnapshot={commitSnapshot}
          commitCoalescedSnapshot={commitCoalescedSnapshot}
          onDuplicateSelected={duplicateSelectedOverlays}
          onDeleteSelected={deleteSelectedOverlays}
        />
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
                  reloadKey={reloadNonce}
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
                          : 'border border-dashed border-slate-400/60 hover:border-rose-400'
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
                            className="absolute -top-3.5 left-1/2 -translate-x-1/2 px-1.5 py-0.5 rounded-t bg-rose-600 text-white text-[9px] leading-none cursor-move whitespace-nowrap"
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
