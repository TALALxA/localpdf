import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { save } from '@tauri-apps/plugin-dialog';
import {
  ArrowLeft,
  ArrowUpRight,
  Bold,
  CheckSquare,
  Circle,
  Eraser,
  FilePenLine,
  FilePlus2,
  Highlighter,
  History,
  ImagePlus,
  Italic,
  LayoutPanelLeft,
  MessageSquarePlus,
  Minus,
  MousePointer,
  PenLine,
  PenTool,
  Plus,
  Redo2,
  RotateCw,
  Save,
  Sparkles,
  Square,
  Strikethrough,
  Trash2,
  Type,
  Underline,
  Undo2,
  X,
} from 'lucide-react';
import {
  clearRecoveryDraft,
  commitPdfEdits,
  getPdfDocumentInfo,
  inspectPageEditableText,
  inspectPdfFormFields,
  loadRecoveryDraft,
  normalizeSaveError,
  pickImageFile,
  pickPdfFiles,
  readLocalImageDataUrl,
  renderPdfPageBlobUrl,
  sampleRegionBackground,
  saveRecoveryDraft,
  suggestOutputCopyPath,
} from '../../lib/ipc';
import type {
  AddedImageOp,
  AddedTextBoxOp,
  EditableTextSpan,
  EditorAnnotationOp,
  FormFieldUpdateOp,
  InPlaceTextEditOp,
  PageEditableTextReport,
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

type EditorPrimaryMode =
  | 'select'
  | 'editText'
  | 'addText'
  | 'coverText'
  | 'markup';

type MarkupSubTool =
  | 'highlight'
  | 'underline'
  | 'strikeout'
  | 'pen'
  | 'rectangle'
  | 'ellipse'
  | 'line'
  | 'arrow'
  | 'stickyNote';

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
  /** Keyed by `${pageIndex}:${objectIndex}` */
  inPlaceEdits: Record<string, InPlaceTextEditOp>;
  addedTexts: AddedTextItem[];
  addedImages: AddedImageItem[];
  annotations: AnnotationItem[];
  /** Keyed by `widgetId` (`p{page}_a{annot}`) */
  formValues: Record<string, { textValue: string; checked: boolean }>;
}

const EMPTY_SNAPSHOT: EditorSnapshot = {
  inPlaceEdits: {},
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
  { value: 'sans', label: 'Sans (Arial / Arimo)' },
  { value: 'calibri', label: 'Calibri / Carlito' },
  { value: 'serif', label: 'Serif (Times / Tinos)' },
  { value: 'mono', label: 'Mono (Consolas / Cousine)' },
];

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

function isSnapshotNonEmpty(
  snap: EditorSnapshot,
  initialForms: Record<string, { textValue: string; checked: boolean }>
): boolean {
  if (Object.keys(snap.inPlaceEdits).length > 0) return true;
  if (snap.addedTexts.length > 0) return true;
  if (snap.addedImages.length > 0) return true;
  if (snap.annotations.length > 0) return true;
  for (const [wid, cur] of Object.entries(snap.formValues)) {
    const base = initialForms[wid];
    if (!base) continue;
    if (base.textValue !== cur.textValue || base.checked !== cur.checked) {
      return true;
    }
  }
  return false;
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
  const navigate = useAppStore((s) => s.navigate);
  const openTool = useAppStore((s) => s.openTool);

  const sourcePath = queuedToolPaths[0] ?? null;

  // Document & security state
  const [docInfo, setDocInfo] = useState<PdfDocumentInfo | null>(null);
  const [passwordMemory, setPasswordMemory] = useState<string | undefined>(
    undefined
  );
  const [loadingDoc, setLoadingDoc] = useState(false);

  // Page view & rendering state
  const [activePage, setActivePage] = useState(0);
  const [zoom, setZoom] = useState(1.15);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [pageBitmapUrl, setPageBitmapUrl] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Editable existing-text & AcroForm inspection cache
  const [textReports, setTextReports] = useState<
    Record<number, PageEditableTextReport>
  >({});
  const [inspectingTextPage, setInspectingTextPage] = useState<number | null>(
    null
  );
  const [formFields, setFormFields] = useState<PdfFormFieldInfo[]>([]);
  const [initialFormMap, setInitialFormMap] = useState<
    Record<string, { textValue: string; checked: boolean }>
  >({});
  const [flattenForms, setFlattenForms] = useState(false);

  // Primary tool mode & styling defaults
  const [mode, setMode] = useState<EditorPrimaryMode>('editText');
  const [markupTool, setMarkupTool] = useState<MarkupSubTool>('highlight');
  const [activeColor, setActiveColor] = useState('#0F172A');
  const [markupColor, setMarkupColor] = useState('#FACC15');
  const [strokeWidthPts, setStrokeWidthPts] = useState(2.2);
  const [defaultFontFamily, setDefaultFontFamily] = useState('sans');
  const [defaultFontSize, setDefaultFontSize] = useState(12);

  // Selection & modals
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [editingSpanKey, setEditingSpanKey] = useState<string | null>(null);
  const [sigModalOpen, setSigModalOpen] = useState(false);
  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);

  // Undo / Redo snapshot stack
  const [past, setPast] = useState<EditorSnapshot[]>([]);
  const [present, setPresent] = useState<EditorSnapshot>(EMPTY_SNAPSHOT);
  const [future, setFuture] = useState<EditorSnapshot[]>([]);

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
    kind: 'move' | 'resize';
    targetType: 'text' | 'image' | 'annotMarkup';
    itemId: string;
    startClientX: number;
    startClientY: number;
    origLeft: number;
    origTop: number;
    origWidth: number;
    origHeight: number;
    pushedUndo: boolean;
    preGestureSnapshot: EditorSnapshot;
  } | null>(null);

  // Commit a discrete state transition onto the Undo stack
  const lastCoalesceRef = useRef<{ key: string; at: number } | null>(null);

  const commitSnapshot = useCallback(
    (updater: (prev: EditorSnapshot) => EditorSnapshot) => {
      lastCoalesceRef.current = null;
      setPresent((prev) => {
        const next = updater(prev);
        setPast((h) => [...h.slice(-(MAX_HISTORY_STEPS - 1)), prev]);
        setFuture([]);
        return next;
      });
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

      setPresent((prev) => {
        const next = updater(prev);
        if (!shouldCoalesce) {
          setPast((h) => [...h.slice(-(MAX_HISTORY_STEPS - 1)), prev]);
        }
        setFuture([]);
        return next;
      });
    },
    []
  );

  const handleUndo = useCallback(() => {
    setPast((prevPast) => {
      if (prevPast.length === 0) return prevPast;
      const previous = prevPast[prevPast.length - 1];
      setPresent((cur) => {
        setFuture((f) => [cur, ...f]);
        return previous;
      });
      return prevPast.slice(0, -1);
    });
  }, []);

  const handleRedo = useCallback(() => {
    setFuture((prevFuture) => {
      if (prevFuture.length === 0) return prevFuture;
      const next = prevFuture[0];
      setPresent((cur) => {
        setPast((p) => [...p.slice(-(MAX_HISTORY_STEPS - 1)), cur]);
        return next;
      });
      return prevFuture.slice(1);
    });
  }, []);

  // Load PDF metadata, form fields, and check for crash-recovery draft when sourcePath changes
  useEffect(() => {
    if (!sourcePath) {
      setDocInfo(null);
      setFormFields([]);
      setTextReports({});
      setPast([]);
      setPresent(EMPTY_SNAPSHOT);
      setFuture([]);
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
        setTextReports({});

        if (!info.needsPassword && !info.errorMessage) {
          const fields = await inspectPdfFormFields(sourcePath, passwordMemory);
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

          setPast([]);
          setFuture([]);
          setPresent({
            ...EMPTY_SNAPSHOT,
            formValues: initMap,
          });

          // Default to Select/Forms if interactive AcroForm fields exist, otherwise Edit Text
          if (fields.length > 0) {
            setMode('select');
          }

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
        passwordMemory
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

  // Inspect existing editable PDF text objects on activePage when in `editText` mode
  // OR when `present.inPlaceEdits` contains edits on `activePage` (e.g. restored crash-recovery draft)
  const activePageHasInPlaceEdits = useMemo(
    () =>
      Object.values(present.inPlaceEdits).some(
        (op) => op.pageIndex === activePage
      ),
    [present.inPlaceEdits, activePage]
  );

  useEffect(() => {
    if (
      (mode !== 'editText' && !activePageHasInPlaceEdits) ||
      !sourcePath ||
      !docInfo ||
      docInfo.needsPassword ||
      docInfo.errorMessage
    ) {
      return;
    }
    if (textReports[activePage]) return;

    let cancelled = false;
    setInspectingTextPage(activePage);
    inspectPageEditableText(sourcePath, activePage, passwordMemory)
      .then((rep) => {
        if (!cancelled) {
          setTextReports((prev) => ({ ...prev, [activePage]: rep }));
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setInspectingTextPage(null);
      });

    return () => {
      cancelled = true;
    };
  }, [
    mode,
    activePageHasInPlaceEdits,
    sourcePath,
    docInfo,
    activePage,
    passwordMemory,
    textReports,
  ]);

  const hasUnsavedChanges = useMemo(
    () => isSnapshotNonEmpty(present, initialFormMap),
    [present, initialFormMap]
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
    for (const op of Object.values(present.inPlaceEdits)) bump(op.pageIndex);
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
        inPlaceEdits: parsed.inPlaceEdits ?? {},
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

  // Surface pointer handlers for creating new text boxes, cover-and-text masks, shapes, highlights, ink, sticky notes
  const handleSurfacePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // Only act on direct clicks on the page surface background (not child controls)
    if (e.target !== e.currentTarget) return;

    setSelectedItemId(null);
    setEditingSpanKey(null);

    const pt = getNormalizedPoint(e.clientX, e.clientY);
    if (!pt) return;

    if (mode === 'select' || mode === 'editText') {
      return;
    }

    if (mode === 'markup' && markupTool === 'stickyNote') {
      const id = makeId('note');
      commitSnapshot((prev) => ({
        ...prev,
        annotations: [
          ...prev.annotations,
          {
            id,
            kind: 'stickyNote',
            pageIndex: activePage,
            left: Math.min(0.92, pt.x),
            top: Math.min(0.92, pt.y),
            contents: 'Note',
            colorHex: '#F59E0B',
          },
        ],
      }));
      setSelectedItemId(id);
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

      if (!g.pushedUndo) {
        g.pushedUndo = true;
        setPast((h) => [
          ...h.slice(-(MAX_HISTORY_STEPS - 1)),
          g.preGestureSnapshot,
        ]);
        setFuture([]);
      }

      setPresent((prev) => {
        const nextLeft =
          g.kind === 'move'
            ? Math.max(0, Math.min(1 - g.origWidth, g.origLeft + dx))
            : g.origLeft;
        const nextTop =
          g.kind === 'move'
            ? Math.max(0, Math.min(1 - g.origHeight, g.origTop + dy))
            : g.origTop;
        const nextWidth =
          g.kind === 'resize'
            ? Math.max(0.03, Math.min(1 - g.origLeft, g.origWidth + dx))
            : g.origWidth;
        const aspectLockedImageHeight =
          g.kind === 'resize' && g.targetType === 'image' && !e.shiftKey
            ? Math.max(
                0.015,
                Math.min(
                  1 - g.origTop,
                  nextWidth * (g.origHeight / Math.max(0.005, g.origWidth))
                )
              )
            : null;
        const nextHeight =
          aspectLockedImageHeight !== null
            ? aspectLockedImageHeight
            : g.kind === 'resize'
              ? Math.max(0.02, Math.min(1 - g.origTop, g.origHeight + dy))
              : g.origHeight;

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
            if (ann.kind === 'stickyNote') {
              return {
                ...ann,
                left: Math.max(0, Math.min(0.95, g.origLeft + dx)),
                top: Math.max(0, Math.min(0.95, g.origTop + dy)),
              };
            }
            return ann;
          }),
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

  // Start move or corner-resize gesture on an overlay item
  const beginItemGesture = (
    e: React.PointerEvent,
    kind: 'move' | 'resize',
    targetType: 'text' | 'image' | 'annotMarkup',
    itemId: string,
    origLeft: number,
    origTop: number,
    origWidth: number,
    origHeight: number
  ) => {
    e.stopPropagation();
    setSelectedItemId(itemId);
    pageSurfaceRef.current?.setPointerCapture(e.pointerId);
    itemGestureRef.current = {
      kind,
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
      inPlaceTextEdits: Object.values(present.inPlaceEdits),
      addedTexts: present.addedTexts.map(({ id: _id, ...rest }) => rest),
      addedImages: present.addedImages.map(
        ({ id: _id, isSignature: _sig, ...rest }) => rest
      ),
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
    const dest = await save({
      title: 'Save Edited PDF Copy',
      defaultPath: suggested,
      filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
    });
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
  const currentPageReport = textReports[activePage];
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
          <span>Back to Tool Hub</span>
        </button>

        <div className="p-8 rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-center shadow-2xs">
          <div className="w-12 h-12 rounded-2xl bg-rose-500/10 text-rose-600 dark:text-rose-400 flex items-center justify-center mx-auto mb-4">
            <FilePenLine className="w-6 h-6" />
          </div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-zinc-100">
            Edit PDF
          </h1>
          <p className="mt-1.5 text-xs text-slate-500 dark:text-zinc-400 max-w-md mx-auto">
            Edit existing PDF text lines directly in place, mask scanned pages
            with Cover & Text, sign with transparent visual e-signatures, add
            markup, and fill AcroForms — 100% offline.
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
            title="Back to Tool Hub"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Hub</span>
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
              title="Select, move, resize items & fill AcroForm fields"
            >
              <MousePointer className="w-3.5 h-3.5" />
              <span>
                Select{formFields.length > 0 ? ` / Forms (${formFields.length})` : ''}
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMode('editText');
                setSelectedItemId(null);
              }}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium transition-colors ${
                mode === 'editText'
                  ? 'bg-white dark:bg-zinc-900 text-rose-600 dark:text-rose-400 shadow-2xs'
                  : 'text-slate-600 dark:text-zinc-300 hover:text-slate-900'
              }`}
              title="Click existing PDF text lines to edit directly in place"
            >
              <PenLine className="w-3.5 h-3.5" />
              <span>Edit Text</span>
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
              title="Drag over scanned or uneditable text to auto-sample paper background and type over it"
            >
              <Eraser className="w-3.5 h-3.5" />
              <span>Cover & Text</span>
            </button>

            <button
              type="button"
              onClick={() => setSigModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium text-slate-600 dark:text-zinc-300 hover:bg-white/60 dark:hover:bg-zinc-900/60"
              title="Place visual e-signature (Draw, Type, or Cleaned Image)"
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

            <button
              type="button"
              onClick={() => {
                setMode('markup');
                setSelectedItemId(null);
              }}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium transition-colors ${
                mode === 'markup'
                  ? 'bg-white dark:bg-zinc-900 text-rose-600 dark:text-rose-400 shadow-2xs'
                  : 'text-slate-600 dark:text-zinc-300 hover:text-slate-900'
              }`}
              title="Highlight, Underline, Strikethrough, Pen, Shapes & Sticky Notes"
            >
              <Highlighter className="w-3.5 h-3.5" />
              <span>Markup</span>
            </button>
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

          <button
            type="button"
            disabled={saving || !docInfo || docInfo.needsPassword}
            onClick={() => setConfirmReplaceOpen(true)}
            className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-200 disabled:opacity-40"
            title="Safely replace original PDF (moves old version to Windows Recycle Bin)"
          >
            Replace
          </button>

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

      {/* Contextual Secondary Sub-Toolbar (Markup Options / Selected Object Properties / Form Flattening) */}
      {docInfo && !docInfo.needsPassword && !docInfo.errorMessage && (
        <div className="px-4 py-1.5 bg-slate-50 dark:bg-zinc-900/75 border-b border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          <div className="flex flex-wrap items-center gap-2">
            {mode === 'editText' && (
              <span className="text-[11px] text-slate-600 dark:text-zinc-300">
                {inspectingTextPage === activePage
                  ? 'Inspecting page text objects...'
                  : `Click any highlighted text span (${currentPageReport?.spans.length ?? 0} detected on page ${activePage + 1}) to edit in place or clear.`}
              </span>
            )}

            {(mode === 'addText' || mode === 'coverText') && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] text-slate-500">
                  {mode === 'coverText'
                    ? 'Drag a box over scanned/old text to auto-sample paper background:'
                    : 'Click or drag on page to place text:'}
                </span>
                <select
                  value={defaultFontFamily}
                  onChange={(e) => setDefaultFontFamily(e.target.value)}
                  className="px-2 py-1 rounded-md bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-xs"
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
                  className="w-14 px-2 py-1 rounded-md bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-xs"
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
            )}

            {mode === 'markup' && (
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: 'highlight', label: 'Highlight', icon: Highlighter },
                    { id: 'underline', label: 'Underline', icon: Underline },
                    { id: 'strikeout', label: 'Strike', icon: Strikethrough },
                    { id: 'pen', label: 'Pen', icon: PenLine },
                    { id: 'rectangle', label: 'Box', icon: Square },
                    { id: 'ellipse', label: 'Circle', icon: Circle },
                    { id: 'line', label: 'Line', icon: Minus },
                    { id: 'arrow', label: 'Arrow', icon: ArrowUpRight },
                    { id: 'stickyNote', label: 'Note', icon: MessageSquarePlus },
                  ] as const
                ).map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setMarkupTool(item.id)}
                      className={`inline-flex items-center gap-1 px-2 py-1 rounded-md font-medium ${
                        markupTool === item.id
                          ? 'bg-rose-600 text-white'
                          : 'bg-white dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 border border-slate-200 dark:border-zinc-700'
                      }`}
                    >
                      <Icon className="w-3 h-3" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}

                <div className="h-4 w-px bg-slate-200 dark:bg-zinc-700 mx-1" />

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
                  <label className="inline-flex items-center gap-1 ml-1 text-[11px] text-slate-500">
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

            {/* Selected Text Box Inspector */}
            {selectedTextItem && (
              <div className="flex flex-wrap items-center gap-1.5 pl-1">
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
            )}

            {/* Selected Image / Signature Inspector */}
            {selectedImageItem && (
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-medium text-slate-600 dark:text-zinc-300">
                  {selectedImageItem.isSignature
                    ? 'Signature selected'
                    : 'Image selected'}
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
            )}

            {/* Selected Annotation Inspector */}
            {selectedAnnotationItem && (
              <div className="flex items-center gap-2">
                {selectedAnnotationItem.kind === 'stickyNote' && (
                  <input
                    type="text"
                    value={selectedAnnotationItem.contents}
                    onChange={(e) => {
                      const val = e.target.value;
                      commitCoalescedSnapshot(
                        `note_${selectedAnnotationItem.id}`,
                        (prev) => ({
                          ...prev,
                          annotations: prev.annotations.map((a) =>
                            a.id === selectedAnnotationItem.id &&
                            a.kind === 'stickyNote'
                              ? { ...a, contents: val }
                              : a
                          ),
                        })
                      );
                    }}
                    placeholder="Sticky note comment..."
                    className="w-60 px-2 py-1 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700"
                  />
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
                  <span>Delete Markup</span>
                </button>
              </div>
            )}
          </div>

          {/* Right side of Sub-Toolbar: AcroForm Flatten Toggle */}
          {formFields.length > 0 && (
            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-[11px] font-medium text-slate-700 dark:text-zinc-200">
              <input
                type="checkbox"
                checked={flattenForms}
                onChange={(e) => setFlattenForms(e.target.checked)}
                className="rounded accent-rose-600"
              />
              <CheckSquare className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" />
              <span>Flatten form fields on save</span>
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
                    setEditingSpanKey(null);
                  }}
                />
              ))}
            </aside>
          )}

        {/* Scrollable Canvas Area */}
        <div
          onWheel={(e) => {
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
          }}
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

            {/* Scanned / Image-Only Page Helper Banner (SPEC.md 3.2) */}
            {mode === 'editText' && currentPageReport?.isScannedImagePage && (
              <div className="mb-4 p-3.5 rounded-xl bg-sky-500/10 border border-sky-500/30 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <Sparkles className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
                  <p className="text-xs text-slate-800 dark:text-zinc-200">
                    Page {activePage + 1} is a scanned image without editable PDF
                    text objects. Use{' '}
                    <span className="font-semibold">Cover & Text</span> to mask
                    any region with its paper background color and type over it.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setMode('coverText')}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-sky-600 hover:bg-sky-700 text-white"
                >
                  Switch to Cover & Text
                </button>
              </div>
            )}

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
                onPointerDown={handleSurfacePointerDown}
                onPointerMove={handleSurfacePointerMove}
                onPointerUp={handleSurfacePointerUp}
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
                  className="absolute inset-0 w-full h-full pointer-events-none"
                >
                  <defs>
                    <marker
                      id="localpdf-arrowhead"
                      markerWidth="8"
                      markerHeight="8"
                      refX="7"
                      refY="4"
                      orient="auto"
                    >
                      <path d="M0,0 L8,4 L0,8 z" fill="currentColor" />
                    </marker>
                  </defs>

                  {currentPageAnnotations.map((ann) => {
                    const isSel = ann.id === selectedItemId;
                    if (ann.kind === 'freehandInk') {
                      const d = ann.points
                        .map(
                          ([x, y], idx) =>
                            `${idx === 0 ? 'M' : 'L'} ${x * 1000} ${y * 1000}`
                        )
                        .join(' ');
                      return (
                        <path
                          key={ann.id}
                          d={d}
                          fill="none"
                          stroke={ann.colorHex}
                          strokeWidth={ann.strokeWidthPts * 1.6}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedItemId(ann.id);
                          }}
                          className={`pointer-events-stroke cursor-pointer ${
                            isSel ? 'opacity-80' : ''
                          }`}
                        />
                      );
                    }
                    if (ann.kind === 'shape') {
                      const x1 = ann.startX * 1000;
                      const y1 = ann.startY * 1000;
                      const x2 = ann.endX * 1000;
                      const y2 = ann.endY * 1000;
                      const sw = ann.strokeWidthPts * 1.6;

                      if (ann.shapeType === 'rectangle') {
                        return (
                          <rect
                            key={ann.id}
                            x={Math.min(x1, x2)}
                            y={Math.min(y1, y2)}
                            width={Math.abs(x2 - x1)}
                            height={Math.abs(y2 - y1)}
                            fill={ann.fillColorHex ?? 'none'}
                            stroke={ann.strokeColorHex}
                            strokeWidth={sw}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedItemId(ann.id);
                            }}
                            className="pointer-events-all cursor-pointer"
                          />
                        );
                      }
                      if (ann.shapeType === 'ellipse') {
                        return (
                          <ellipse
                            key={ann.id}
                            cx={(x1 + x2) / 2}
                            cy={(y1 + y2) / 2}
                            rx={Math.abs(x2 - x1) / 2}
                            ry={Math.abs(y2 - y1) / 2}
                            fill={ann.fillColorHex ?? 'none'}
                            stroke={ann.strokeColorHex}
                            strokeWidth={sw}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedItemId(ann.id);
                            }}
                            className="pointer-events-all cursor-pointer"
                          />
                        );
                      }
                      return (
                        <g
                          key={ann.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedItemId(ann.id);
                          }}
                          className="pointer-events-stroke cursor-pointer"
                        >
                          <line
                            x1={x1}
                            y1={y1}
                            x2={x2}
                            y2={y2}
                            stroke={ann.strokeColorHex}
                            strokeWidth={sw}
                            strokeLinecap="round"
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
                              return (
                                <polyline
                                  points={`${wx1},${wy1} ${x2},${y2} ${wx2},${wy2}`}
                                  fill="none"
                                  stroke={ann.strokeColorHex}
                                  strokeWidth={sw}
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                />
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

                {/* 2. Existing PDF Text Spans (`Edit Text` mode + committed in-place live preview) */}
                {(currentPageReport?.spans ?? []).map((span: EditableTextSpan) => {
                  const key = `${activePage}:${span.objectIndex}`;
                  const editedOp = present.inPlaceEdits[key];
                  const isEditingThis = editingSpanKey === key;

                  if (mode !== 'editText' && !editedOp) {
                    return null;
                  }

                  const fontPx = Math.max(
                    9,
                    (editedOp?.fontSizePts ?? span.fontSizePts) * zoom
                  );

                  return (
                    <div
                      key={key}
                      style={{
                        left: `${span.rect.left * 100}%`,
                        top: `${span.rect.top * 100}%`,
                        minWidth: `${span.rect.width * 100}%`,
                        minHeight: `${span.rect.height * 100}%`,
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (mode === 'editText' || editedOp) {
                          setEditingSpanKey(key);
                          setSelectedItemId(null);
                        }
                      }}
                      className={`absolute rounded-[2px] transition-colors ${
                        isEditingThis
                          ? 'z-30 ring-2 ring-rose-600 bg-white shadow-md'
                          : editedOp
                            ? 'z-10 bg-white ring-1 ring-emerald-500/70 cursor-pointer'
                            : 'hover:bg-rose-500/10 hover:ring-1 hover:ring-rose-500/70 border border-dashed border-sky-500/40 cursor-text'
                      }`}
                    >
                      {isEditingThis ? (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="flex items-center gap-1 p-0.5 bg-white"
                        >
                          <input
                            type="text"
                            autoFocus
                            value={editedOp ? editedOp.newText : span.text}
                            onChange={(e) => {
                              const val = e.target.value;
                              commitCoalescedSnapshot(`span_${key}`, (prev) => ({
                                ...prev,
                                inPlaceEdits: {
                                  ...prev.inPlaceEdits,
                                  [key]: {
                                    pageIndex: activePage,
                                    objectIndex: span.objectIndex,
                                    originalText: span.text,
                                    newText: val,
                                    colorHex:
                                      prev.inPlaceEdits[key]?.colorHex ??
                                      span.colorHex,
                                    fontSizePts:
                                      prev.inPlaceEdits[key]?.fontSizePts ??
                                      span.fontSizePts,
                                  },
                                },
                              }));
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === 'Escape') {
                                setEditingSpanKey(null);
                              }
                            }}
                            style={{
                              fontSize: `${fontPx}px`,
                              color: editedOp?.colorHex ?? span.colorHex,
                            }}
                            className="min-w-[140px] px-1 py-0.5 bg-white focus:outline-none"
                          />
                          <input
                            type="number"
                            min={5}
                            max={96}
                            value={Math.round(
                              editedOp?.fontSizePts ?? span.fontSizePts
                            )}
                            onChange={(e) => {
                              const sz = Math.max(
                                5,
                                Math.min(96, Number(e.target.value) || 12)
                              );
                              commitCoalescedSnapshot(
                                `spansz_${key}`,
                                (prev) => ({
                                  ...prev,
                                  inPlaceEdits: {
                                    ...prev.inPlaceEdits,
                                    [key]: {
                                      pageIndex: activePage,
                                      objectIndex: span.objectIndex,
                                      originalText: span.text,
                                      newText:
                                        prev.inPlaceEdits[key]?.newText ??
                                        span.text,
                                      colorHex:
                                        prev.inPlaceEdits[key]?.colorHex ??
                                        span.colorHex,
                                      fontSizePts: sz,
                                    },
                                  },
                                })
                              );
                            }}
                            title="Font size (pt)"
                            className="w-12 px-1 py-0.5 text-[11px] rounded border border-slate-200 text-slate-800 bg-slate-50"
                          />
                          <input
                            type="color"
                            value={editedOp?.colorHex ?? span.colorHex}
                            onChange={(e) => {
                              const hex = e.target.value;
                              commitSnapshot((prev) => ({
                                ...prev,
                                inPlaceEdits: {
                                  ...prev.inPlaceEdits,
                                  [key]: {
                                    pageIndex: activePage,
                                    objectIndex: span.objectIndex,
                                    originalText: span.text,
                                    newText:
                                      prev.inPlaceEdits[key]?.newText ??
                                      span.text,
                                    colorHex: hex,
                                    fontSizePts:
                                      prev.inPlaceEdits[key]?.fontSizePts ??
                                      span.fontSizePts,
                                  },
                                },
                              }));
                            }}
                            title="Text color"
                            className="w-5 h-5 cursor-pointer border-0 bg-transparent shrink-0"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              commitSnapshot((prev) => ({
                                ...prev,
                                inPlaceEdits: {
                                  ...prev.inPlaceEdits,
                                  [key]: {
                                    pageIndex: activePage,
                                    objectIndex: span.objectIndex,
                                    originalText: span.text,
                                    newText: '',
                                    colorHex: span.colorHex,
                                    fontSizePts: span.fontSizePts,
                                  },
                                },
                              }));
                              setEditingSpanKey(null);
                            }}
                            title="Delete this text line from PDF stream"
                            className="p-1 rounded text-rose-600 hover:bg-rose-50"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                          {editedOp && (
                            <button
                              type="button"
                              onClick={() => {
                                commitSnapshot((prev) => {
                                  const copy = { ...prev.inPlaceEdits };
                                  delete copy[key];
                                  return { ...prev, inPlaceEdits: copy };
                                });
                                setEditingSpanKey(null);
                              }}
                              title="Revert to original PDF text"
                              className="px-1.5 py-0.5 rounded text-[10px] bg-slate-100 text-slate-600 hover:bg-slate-200"
                            >
                              Revert
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setEditingSpanKey(null)}
                            className="p-0.5 text-slate-400 hover:text-slate-700"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : editedOp ? (
                        editedOp.newText.trim() === '' ? (
                          <div className="w-full h-full min-h-[12px] flex items-center">
                            {mode === 'editText' && (
                              <span className="text-[9px] text-rose-500/80 px-1 italic">
                                [Cleared — click to revert]
                              </span>
                            )}
                          </div>
                        ) : (
                          <div
                            style={{
                              fontSize: `${fontPx}px`,
                              lineHeight: 1.05,
                              color: editedOp.colorHex ?? span.colorHex,
                              fontWeight: span.isBold ? 700 : 400,
                              fontStyle: span.isItalic ? 'italic' : 'normal',
                            }}
                            className="whitespace-pre px-0.5"
                          >
                            {editedOp.newText}
                          </div>
                        )
                      ) : null}
                    </div>
                  );
                })}

                {/* 3. Text Markup Annotations (Highlight, Underline, Strikethrough) & Sticky Notes */}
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
                            'annotMarkup',
                            ann.id,
                            ann.left,
                            ann.top,
                            ann.width,
                            ann.height
                          )
                        }
                        className={`absolute cursor-move ${
                          isSel ? 'ring-2 ring-rose-500' : ''
                        }`}
                      >
                        {ann.markupType === 'strikeout' && (
                          <div
                            style={{ backgroundColor: ann.colorHex }}
                            className="w-full h-[2.5px] absolute top-1/2 -translate-y-1/2"
                          />
                        )}
                      </div>
                    );
                  }
                  if (ann.kind === 'stickyNote') {
                    return (
                      <div
                        key={ann.id}
                        style={{
                          left: `${ann.left * 100}%`,
                          top: `${ann.top * 100}%`,
                        }}
                        onPointerDown={(e) =>
                          beginItemGesture(
                            e,
                            'move',
                            'annotMarkup',
                            ann.id,
                            ann.left,
                            ann.top,
                            0.04,
                            0.04
                          )
                        }
                        title={ann.contents}
                        className={`absolute z-20 w-6 h-6 rounded-md bg-amber-400 text-slate-900 shadow-md flex items-center justify-center cursor-move ${
                          isSel ? 'ring-2 ring-rose-600' : ''
                        }`}
                      >
                        <MessageSquarePlus className="w-3.5 h-3.5" />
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
                        value={tb.text}
                        placeholder={
                          tb.coverBackgroundHex ? 'Type over covered area...' : 'Type text...'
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
                      {/* Drag handle bar at top-left when selected + resize handle at bottom-right */}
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
                            className="absolute -top-3 left-0 px-1.5 py-0.2 rounded-t bg-rose-600 text-white text-[9px] cursor-move"
                          >
                            Move
                          </div>
                          <div
                            onPointerDown={(e) =>
                              beginItemGesture(
                                e,
                                'resize',
                                'text',
                                tb.id,
                                tb.left,
                                tb.top,
                                tb.width,
                                tb.height
                              )
                            }
                            className="absolute -bottom-1.5 -right-1.5 w-3.5 h-3.5 rounded-full bg-rose-600 border-2 border-white cursor-nwse-resize"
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
                        <div
                          onPointerDown={(e) =>
                            beginItemGesture(
                              e,
                              'resize',
                              'image',
                              img.id,
                              img.left,
                              img.top,
                              img.width,
                              img.height
                            )
                          }
                          className="absolute -bottom-1.5 -right-1.5 w-3.5 h-3.5 rounded-full bg-rose-600 border-2 border-white cursor-nwse-resize"
                        />
                      )}
                    </div>
                  );
                })}

                {/* 6. Interactive AcroForm Widget Overlays (`select` mode) */}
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
