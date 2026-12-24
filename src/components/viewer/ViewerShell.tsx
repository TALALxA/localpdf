import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ArrowLeft,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Columns2,
  Contrast,
  ExternalLink,
  FileDown,
  FilePenLine,
  FileText,
  Info,
  KeyRound,
  LayoutPanelLeft,
  LayoutPanelTop,
  Lock,
  Maximize2,
  Minus,
  Plus,
  Printer,
  RotateCcw,
  RotateCw,
  Save,
  Scissors,
  Search,
  ShieldCheck,
  Star,
  X,
} from 'lucide-react';
import { formatFileSize } from '../../lib/format';
import {
  commitPdfEdits,
  inspectPdfFormFields,
  listFavoritePdfs,
  pickSavePdfDestination,
  printPdfDocument,
  renderPdfPageBlobUrl,
  revealInExplorer,
  searchInPdf,
  subscribePrintProgress,
  suggestOutputCopyPath,
  toggleFavoritePdf,
} from '../../lib/ipc';
import type {
  FormFieldUpdateOp,
  InDocSearchMatch,
  PdfBookmarkNode,
  PdfFormFieldInfo,
  PdfPageDimension,
  ViewerTabSession,
} from '../../lib/types';
import { useAppStore } from '../../stores/appStore';
import { FormWidgetsOverlay } from '../common/FormWidgetsOverlay';
import { LazyPdfThumbnail } from '../common/LazyPdfThumbnail';
import { ToastBanner, useToast } from '../common/ToastBanner';
import { PdfTextLayer } from './PdfTextLayer';
import { ViewerTabBar } from './ViewerTabBar';

const EMPTY_PAGE_MATCHES: PageSearchOverlayMatch[] = [];
const EMPTY_PAGE_FORMS: PdfFormFieldInfo[] = [];
const VIEWER_RENDER_WINDOW_RADIUS = 4;

interface PageSearchOverlayMatch {
  globalMatchIndex: number;
  match: InDocSearchMatch;
}

interface PdfPageSlotProps {
  docPath: string;
  password?: string;
  page: PdfPageDimension;
  displayWidthPx: number;
  displayHeightPx: number;
  viewRotation: 0 | 90 | 180 | 270;
  darkReadingMode: boolean;
  inRenderWindow: boolean;
  pageMatches: PageSearchOverlayMatch[];
  activeGlobalMatchIndex: number;
  pageFormFields: PdfFormFieldInfo[];
  formValues: Record<string, { textValue: string; checked: boolean }>;
  onUpdateFormField: (
    field: PdfFormFieldInfo,
    next: { textValue: string; checked: boolean }
  ) => void;
  registerPageEl: (pageIndex: number, el: HTMLDivElement | null) => void;
}

const PdfPageSlot = memo(function PdfPageSlot({
  docPath,
  password,
  page,
  displayWidthPx,
  displayHeightPx,
  viewRotation,
  darkReadingMode,
  inRenderWindow,
  pageMatches,
  activeGlobalMatchIndex,
  pageFormFields,
  formValues,
  onUpdateFormField,
  registerPageEl,
}: PdfPageSlotProps) {
  const activeUrlRef = useRef<string | null>(null);
  const [imgUrl, setImgUrl] = useState<string | null>(null);

  const setRef = useCallback(
    (el: HTMLDivElement | null) => {
      registerPageEl(page.pageIndex, el);
    },
    [page.pageIndex, registerPageEl]
  );

  // Render crisp high-DPI bitmap while inside the active window; evict & revoke when scrolled far away
  useEffect(() => {
    if (!inRenderWindow) {
      if (activeUrlRef.current) {
        URL.revokeObjectURL(activeUrlRef.current);
        activeUrlRef.current = null;
        setImgUrl(null);
      }
      return;
    }

    let cancelled = false;
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const targetPhysicalWidth = Math.min(
      3200,
      Math.max(160, Math.round(displayWidthPx * dpr))
    );

    const timer = setTimeout(() => {
      renderPdfPageBlobUrl(
        docPath,
        page.pageIndex,
        targetPhysicalWidth,
        password
      )
        .then((newUrl) => {
          if (cancelled) {
            URL.revokeObjectURL(newUrl);
            return;
          }
          const prev = activeUrlRef.current;
          activeUrlRef.current = newUrl;
          setImgUrl(newUrl);
          if (prev && prev !== newUrl) URL.revokeObjectURL(prev);
        })
        .catch(() => {});
    }, 80);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [inRenderWindow, docPath, page.pageIndex, displayWidthPx, password]);

  // Cleanup final blob URL on unmount without mutating state
  useEffect(() => {
    return () => {
      if (activeUrlRef.current) {
        URL.revokeObjectURL(activeUrlRef.current);
        activeUrlRef.current = null;
      }
    };
  }, []);

  const isQuarterTurn = viewRotation === 90 || viewRotation === 270;
  const outerW = Math.round(isQuarterTurn ? displayHeightPx : displayWidthPx);
  const outerH = Math.round(isQuarterTurn ? displayWidthPx : displayHeightPx);
  const innerW = Math.round(displayWidthPx);
  const innerH = Math.round(displayHeightPx);

  return (
    <div
      ref={setRef}
      data-page-index={page.pageIndex}
      style={{
        width: `${outerW}px`,
        height: `${outerH}px`,
      }}
      className="relative bg-white shadow-md rounded-xs overflow-hidden border border-slate-200/80 dark:border-zinc-800 shrink-0"
    >
      <div
        style={{
          width: `${innerW}px`,
          height: `${innerH}px`,
          position: 'absolute',
          left: '50%',
          top: '50%',
          transform: `translate(-50%, -50%)${
            viewRotation !== 0 ? ` rotate(${viewRotation}deg)` : ''
          }`,
        }}
      >
        {imgUrl ? (
          <img
            src={imgUrl}
            alt={`Page ${page.pageIndex + 1}`}
            draggable={false}
            style={
              darkReadingMode
                ? { filter: 'invert(0.88) hue-rotate(180deg)' }
                : undefined
            }
            className="w-full h-full block object-fill select-none pointer-events-none"
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center text-xs text-slate-400 select-none">
            Page {page.pageIndex + 1}
          </div>
        )}

        {/* Transparent Selectable Text Layer (Ctrl+C copy, zoom & rotation aligned) */}
        <PdfTextLayer
          docPath={docPath}
          pageIndex={page.pageIndex}
          password={password}
          innerWidthPx={innerW}
          innerHeightPx={innerH}
          inRenderWindow={inRenderWindow}
        />

        {/* Ctrl+F Search Match Highlight Overlays */}
        {pageMatches.map(({ globalMatchIndex, match }) => {
          const isCurrent = globalMatchIndex === activeGlobalMatchIndex;
          return match.rects.map((r, rIdx) => (
            <div
              key={`${globalMatchIndex}-${rIdx}`}
              data-active-match={isCurrent && rIdx === 0 ? 'true' : undefined}
              style={{
                left: `${r.left * 100}%`,
                top: `${r.top * 100}%`,
                width: `${r.width * 100}%`,
                height: `${r.height * 100}%`,
              }}
              className={`pointer-events-none absolute rounded-[2px] transition-colors ${
                isCurrent
                  ? 'bg-orange-500/45 ring-2 ring-rose-600 z-10'
                  : 'bg-amber-400/35'
              }`}
            />
          ));
        })}

        {/* Interactive Form Widgets */}
        <FormWidgetsOverlay
          fields={pageFormFields}
          formValues={formValues}
          radioNamePrefix="viewer_radio"
          onUpdateField={(field, next) => onUpdateFormField(field, next)}
        />
      </div>
    </div>
  );
});

function SidebarThumbnailItem({
  docPath,
  password,
  pageIndex,
  active,
  onClick,
}: {
  docPath: string;
  password?: string;
  pageIndex: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`Jump to page ${pageIndex + 1}`}
      aria-current={active ? 'page' : undefined}
      className={`w-full p-2 rounded-lg flex flex-col items-center gap-1.5 transition-colors ${
        active
          ? 'bg-rose-500/15 ring-1 ring-rose-500'
          : 'hover:bg-slate-200/60 dark:hover:bg-zinc-800/70'
      }`}
    >
      <LazyPdfThumbnail
        docPath={docPath}
        password={password}
        pageIndex={pageIndex}
        targetWidthPx={170}
        eager={pageIndex < 8}
        alt={`Thumbnail ${pageIndex + 1}`}
        className="w-28 aspect-[1/1.38] bg-white rounded-xs border border-slate-200 dark:border-zinc-700 overflow-hidden flex items-center justify-center shadow-2xs"
        imgClassName="w-full h-full object-contain"
        placeholder={
          <span className="text-[10px] text-slate-400">{pageIndex + 1}</span>
        }
      />
      <span
        className={`text-[11px] tabular-nums ${
          active
            ? 'font-semibold text-rose-600 dark:text-rose-400'
            : 'text-slate-500 dark:text-zinc-400'
        }`}
      >
        {pageIndex + 1}
      </span>
    </button>
  );
}

function findActiveBookmarkKey(
  nodes: PdfBookmarkNode[],
  currentPage: number
): string | null {
  let bestKey: string | null = null;
  let bestPage = -1;

  const visit = (list: PdfBookmarkNode[], prefix: string) => {
    list.forEach((node, idx) => {
      const key = `${prefix}/${idx}`;
      if (
        node.pageIndex !== null &&
        node.pageIndex <= currentPage &&
        node.pageIndex >= bestPage
      ) {
        bestPage = node.pageIndex;
        bestKey = key;
      }
      if (node.children.length > 0) {
        visit(node.children, key);
      }
    });
  };
  visit(nodes, 'root');
  return bestKey;
}

function filterBookmarkNodes(
  nodes: PdfBookmarkNode[],
  queryLower: string
): PdfBookmarkNode[] {
  if (!queryLower) return nodes;
  const result: PdfBookmarkNode[] = [];
  for (const node of nodes) {
    const filteredChildren = filterBookmarkNodes(node.children, queryLower);
    if (
      node.title.toLowerCase().includes(queryLower) ||
      filteredChildren.length > 0
    ) {
      result.push({ ...node, children: filteredChildren });
    }
  }
  return result;
}

function BookmarkTreeItem({
  node,
  nodeKey,
  depth,
  activeKey,
  expandOverride,
  onJumpPage,
}: {
  node: PdfBookmarkNode;
  nodeKey: string;
  depth: number;
  activeKey: string | null;
  expandOverride: { expanded: boolean; tick: number } | null;
  onJumpPage: (pageIndex: number) => void;
}) {
  const [expanded, setExpanded] = useState(depth < 1);
  const hasChildren = node.children.length > 0;
  const isActive = nodeKey === activeKey;

  useEffect(() => {
    if (expandOverride) {
      setExpanded(expandOverride.expanded);
    }
  }, [expandOverride]);

  return (
    <div>
      <div
        style={{ paddingLeft: `${depth * 12 + 8}px` }}
        className={`flex items-center gap-1 py-1 pr-2 rounded-md text-xs transition-colors ${
          isActive
            ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300 font-semibold'
            : 'hover:bg-slate-200/60 dark:hover:bg-zinc-800/70 text-slate-700 dark:text-zinc-200'
        }`}
      >
        {hasChildren ? (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-label={expanded ? 'Collapse section' : 'Expand section'}
            className="p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 shrink-0"
          >
            {expanded ? (
              <ChevronDown className="w-3 h-3" />
            ) : (
              <ChevronRight className="w-3 h-3" />
            )}
          </button>
        ) : (
          <span className="w-4 shrink-0" />
        )}
        <button
          type="button"
          disabled={node.pageIndex === null}
          onClick={() => {
            if (node.pageIndex !== null) onJumpPage(node.pageIndex);
          }}
          title={node.title}
          className="flex-1 text-left truncate disabled:opacity-50"
        >
          {node.title}
        </button>
        {node.pageIndex !== null && (
          <span className="text-[10px] text-slate-400 tabular-nums shrink-0">
            {node.pageIndex + 1}
          </span>
        )}
      </div>
      {hasChildren && expanded && (
        <div>
          {node.children.map((child, idx) => (
            <BookmarkTreeItem
              key={`${nodeKey}/${idx}`}
              node={child}
              nodeKey={`${nodeKey}/${idx}`}
              depth={depth + 1}
              activeKey={activeKey}
              expandOverride={expandOverride}
              onJumpPage={onJumpPage}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ViewerDocumentPane({ tab }: { tab: ViewerTabSession }) {
  const viewerDoc = tab.doc;
  const viewerLoading = tab.loading;
  const viewerPasswordMemory = tab.passwordMemory;
  const viewerInitialPage = tab.initialPage;
  const viewerInitialSearch = tab.initialSearch;
  const viewerJumpNonce = tab.jumpNonce;
  const previousView = useAppStore((s) => s.preViewerView);
  const navigate = useAppStore((s) => s.navigate);
  const openTool = useAppStore((s) => s.openTool);
  const openPdfInViewer = useAppStore((s) => s.openPdfInViewer);
  const consumeViewerTabJump = useAppStore((s) => s.consumeViewerTabJump);
  const bumpLibraryRefresh = useAppStore((s) => s.bumpLibraryRefresh);
  const updateViewerTabViewState = useAppStore(
    (s) => s.updateViewerTabViewState
  );
  const updateViewerTabFormDraft = useAppStore(
    (s) => s.updateViewerTabFormDraft
  );
  const tabFormDraftRef = useRef(tab.formDraft);
  tabFormDraftRef.current = tab.formDraft;

  const [passwordInput, setPasswordInput] = useState('');
  const [printing, setPrinting] = useState(false);
  const {
    message: viewerToast,
    show: showViewerToast,
    dismiss: dismissViewerToast,
  } = useToast(4200);

  // Zoom, reading mode & layout state initialized from this tab's saved viewState
  const [zoomScale, setZoomScale] = useState(tab.viewState.zoomScale);
  const [fitMode, setFitMode] = useState<'custom' | 'width' | 'page'>(
    tab.viewState.fitMode
  );
  const [twoPageSpread, setTwoPageSpread] = useState(
    tab.viewState.twoPageSpread
  );
  const [viewRotation, setViewRotation] = useState<0 | 90 | 180 | 270>(
    tab.viewState.viewRotation
  );
  const [darkReadingMode, setDarkReadingMode] = useState(
    tab.viewState.darkReadingMode
  );
  const [viewportSize, setViewportSize] = useState({ width: 900, height: 700 });
  const [currentPage, setCurrentPage] = useState(tab.viewState.currentPage);
  const [pageInputText, setPageInputText] = useState(
    String(tab.viewState.currentPage + 1)
  );

  // Favorite & Document Info popover
  const [isFavorite, setIsFavorite] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const infoPopoverRef = useRef<HTMLDivElement | null>(null);

  // Left drawer (Thumbnails / Bookmarks)
  const [drawerOpen, setDrawerOpen] = useState(tab.viewState.drawerOpen);
  const [drawerTab, setDrawerTab] = useState<'thumbnails' | 'bookmarks'>(
    tab.viewState.drawerTab === 'outline' ? 'bookmarks' : 'thumbnails'
  );
  const [bookmarkFilter, setBookmarkFilter] = useState('');
  const [bookmarkExpandOverride, setBookmarkExpandOverride] = useState<{
    expanded: boolean;
    tick: number;
  } | null>(null);

  // Ctrl+F in-document search state
  const [findOpen, setFindOpen] = useState(tab.viewState.findOpen);
  const [findQuery, setFindQuery] = useState(tab.viewState.findQuery);
  const [findMatchCase, setFindMatchCase] = useState(
    tab.viewState.findMatchCase
  );
  const [findWholeWord, setFindWholeWord] = useState(
    tab.viewState.findWholeWord
  );
  const [findMatches, setFindMatches] = useState<InDocSearchMatch[]>([]);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const [findSearching, setFindSearching] = useState(false);

  // In-viewer form field state (restored from tab.formDraft if user switched tabs)
  const [formFields, setFormFields] = useState<PdfFormFieldInfo[]>(
    tab.formDraft?.fields ?? []
  );
  const [initialFormValues, setInitialFormValues] = useState<
    Record<string, { textValue: string; checked: boolean }>
  >(tab.formDraft?.initialValues ?? {});
  const [formValues, setFormValues] = useState<
    Record<string, { textValue: string; checked: boolean }>
  >(tab.formDraft?.values ?? {});
  const [flattenOnViewerSave, setFlattenOnViewerSave] = useState(false);
  const [savingFilledForm, setSavingFilledForm] = useState(false);
  const [savedFormNotice, setSavedFormNotice] = useState<string | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const pageElementsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const latestViewStateRef = useRef(tab.viewState);
  latestViewStateRef.current = {
    currentPage,
    scrollTop: scrollContainerRef.current?.scrollTop ?? tab.viewState.scrollTop,
    zoomScale,
    fitMode,
    twoPageSpread,
    viewRotation,
    darkReadingMode,
    drawerOpen,
    drawerTab: drawerTab === 'bookmarks' ? 'outline' : 'thumbs',
    findOpen,
    findQuery,
    findMatchCase,
    findWholeWord,
  };

  // Persist tab viewState back to store whenever switching away / unmounting
  useEffect(() => {
    const tabId = tab.id;
    return () => {
      updateViewerTabViewState(tabId, latestViewStateRef.current);
    };
  }, [tab.id, updateViewerTabViewState]);

  // Restore saved scroll offset when returning to a previously scrolled tab
  const restoredScrollRef = useRef(false);
  useEffect(() => {
    if (
      restoredScrollRef.current ||
      viewerJumpNonce > 0 ||
      !viewerDoc ||
      viewerDoc.needsPassword ||
      viewerDoc.pages.length === 0
    ) {
      return;
    }
    restoredScrollRef.current = true;
    if (tab.viewState.scrollTop > 0 && scrollContainerRef.current) {
      requestAnimationFrame(() => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = tab.viewState.scrollTop;
        }
      });
    }
  }, [viewerDoc, viewerJumpNonce, tab.viewState.scrollTop]);

  // Listen for print progress updates while printing is active
  useEffect(() => {
    if (!printing) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void subscribePrintProgress((p) => {
      showViewerToast(`Printing page ${p.currentPage} of ${p.totalPages}...`);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [printing, showViewerToast]);

  const handlePrint = useCallback(async () => {
    if (!viewerDoc || viewerDoc.needsPassword || viewerDoc.pages.length === 0 || printing) {
      return;
    }
    setPrinting(true);
    try {
      const outcome = await printPdfDocument(
        viewerDoc.path,
        viewerPasswordMemory
      );
      if (!outcome.cancelled && outcome.printedPages > 0) {
        showViewerToast(
          `Sent ${outcome.printedPages} ${
            outcome.printedPages === 1 ? 'page' : 'pages'
          } to printer.`
        );
      }
    } catch (err) {
      showViewerToast(`Print failed: ${String(err)}`);
    } finally {
      setPrinting(false);
    }
  }, [viewerDoc, viewerPasswordMemory, printing, showViewerToast]);

  const registerPageEl = useCallback(
    (pageIndex: number, el: HTMLDivElement | null) => {
      if (el) pageElementsRef.current.set(pageIndex, el);
      else pageElementsRef.current.delete(pageIndex);
    },
    []
  );

  const scrollToPage = useCallback((pageIdx: number) => {
    const clamped = Math.max(0, pageIdx);
    setCurrentPage(clamped);
    setPageInputText(String(clamped + 1));
    const el = pageElementsRef.current.get(clamped);
    if (el) {
      el.scrollIntoView({ behavior: 'auto', block: 'start' });
    }
  }, []);

  const scrollToActiveMatchRect = useCallback((pageIdx: number) => {
    scrollToPage(pageIdx);
    requestAnimationFrame(() => {
      const container = scrollContainerRef.current;
      const activeEl = container?.querySelector<HTMLElement>(
        '[data-active-match="true"]'
      );
      if (activeEl) {
        activeEl.scrollIntoView({
          behavior: 'smooth',
          block: 'center',
          inline: 'nearest',
        });
      }
    });
  }, [scrollToPage]);

  // Close Document Info popover on outside click or Escape
  useEffect(() => {
    if (!infoOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        infoPopoverRef.current &&
        !infoPopoverRef.current.contains(e.target as Node)
      ) {
        setInfoOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setInfoOpen(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [infoOpen]);

  // Sync favorite status when document changes
  useEffect(() => {
    setInfoOpen(false);
    setBookmarkFilter('');
    if (!viewerDoc) {
      setIsFavorite(false);
      return;
    }
    let cancelled = false;
    const targetLower = viewerDoc.path.toLowerCase();
    listFavoritePdfs()
      .then((favs) => {
        if (!cancelled) {
          setIsFavorite(favs.some((f) => f.path.toLowerCase() === targetLower));
        }
      })
      .catch(() => {
        if (!cancelled) setIsFavorite(false);
      });
    return () => {
      cancelled = true;
    };
  }, [viewerDoc?.path]);

  // Measure scroll viewport for Fit Width / Fit Page
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const measure = () => {
      setViewportSize({
        width: Math.max(320, el.clientWidth - 48),
        height: Math.max(320, el.clientHeight - 40),
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [drawerOpen, viewerDoc?.path]);

  // Apply explicit initial page & initial search jumps (e.g. from Library Search) once,
  // then clear them from the tab so subsequent tab switches never clobber user scroll position.
  const appliedJumpNonceRef = useRef<number>(0);
  useEffect(() => {
    if (
      viewerJumpNonce <= 0 ||
      appliedJumpNonceRef.current === viewerJumpNonce ||
      !viewerDoc ||
      viewerDoc.needsPassword ||
      viewerDoc.pages.length === 0
    ) {
      return;
    }
    appliedJumpNonceRef.current = viewerJumpNonce;

    if (viewerInitialSearch.trim()) {
      setFindOpen(true);
      setFindQuery(viewerInitialSearch.trim());
    }

    const target = Math.min(
      viewerDoc.pages.length - 1,
      Math.max(0, viewerInitialPage)
    );
    setCurrentPage(target);
    setPageInputText(String(target + 1));
    requestAnimationFrame(() => {
      scrollToPage(target);
    });
    consumeViewerTabJump(tab.id);
  }, [
    tab.id,
    viewerDoc?.path,
    viewerDoc?.needsPassword,
    viewerDoc?.pages.length,
    viewerInitialPage,
    viewerInitialSearch,
    viewerJumpNonce,
    scrollToPage,
    consumeViewerTabJump,
  ]);

  // Inspect interactive form fields when opening a document (unless already cached in tab.formDraft)
  useEffect(() => {
    setSavedFormNotice(null);
    if (!viewerDoc || viewerDoc.needsPassword || viewerDoc.errorMessage) {
      setFormFields([]);
      setInitialFormValues({});
      setFormValues({});
      return;
    }
    if (tabFormDraftRef.current && tabFormDraftRef.current.fields.length > 0) {
      return;
    }
    let cancelled = false;
    inspectPdfFormFields(viewerDoc.path, viewerPasswordMemory)
      .then((fields) => {
        if (cancelled) return;
        setFormFields(fields);
        const init: Record<string, { textValue: string; checked: boolean }> = {};
        for (const f of fields) {
          init[f.widgetId] = { textValue: f.textValue, checked: f.checked };
        }
        setInitialFormValues(init);
        setFormValues(init);
      })
      .catch(() => {
        if (!cancelled) {
          setFormFields([]);
          setInitialFormValues({});
          setFormValues({});
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    viewerDoc?.path,
    viewerDoc?.needsPassword,
    viewerDoc?.errorMessage,
    viewerPasswordMemory,
  ]);

  const handleUpdateViewerFormField = useCallback(
    (
      field: PdfFormFieldInfo,
      next: { textValue: string; checked: boolean }
    ) => {
      setFormValues((prev) => {
        const updated = { ...prev };
        if (field.fieldKind === 'radio' && next.checked) {
          for (const f of formFields) {
            if (f.fieldKind === 'radio' && f.fieldName === field.fieldName) {
              updated[f.widgetId] = {
                textValue: f.textValue,
                checked: f.widgetId === field.widgetId,
              };
            }
          }
        } else {
          updated[field.widgetId] = next;
        }
        return updated;
      });
    },
    [formFields]
  );

  const formFieldsByPage = useMemo(() => {
    const map = new Map<number, PdfFormFieldInfo[]>();
    for (const f of formFields) {
      const list = map.get(f.pageIndex) ?? [];
      list.push(f);
      map.set(f.pageIndex, list);
    }
    return map;
  }, [formFields]);

  const modifiedFormUpdates = useMemo(() => {
    const updates: FormFieldUpdateOp[] = [];
    for (const f of formFields) {
      const cur = formValues[f.widgetId];
      const base = initialFormValues[f.widgetId];
      if (!cur || !base) continue;
      if (cur.textValue !== base.textValue || cur.checked !== base.checked) {
        updates.push({
          pageIndex: f.pageIndex,
          annotationIndex: f.annotationIndex,
          fieldName: f.fieldName,
          fieldKind: f.fieldKind,
          textValue: cur.textValue,
          checked: cur.checked,
        });
      }
    }
    return updates;
  }, [formFields, formValues, initialFormValues]);

  // Sync form draft state into this tab so tab switches preserve form edits and close guards work per-tab
  useEffect(() => {
    if (!viewerDoc || viewerDoc.needsPassword || formFields.length === 0) {
      return;
    }
    updateViewerTabFormDraft(tab.id, {
      fields: formFields,
      values: formValues,
      initialValues: initialFormValues,
      dirty: modifiedFormUpdates.length > 0,
    });
  }, [
    tab.id,
    viewerDoc,
    formFields,
    formValues,
    initialFormValues,
    modifiedFormUpdates.length,
    updateViewerTabFormDraft,
  ]);

  const handleSaveFilledFormCopy = async () => {
    if (!viewerDoc || modifiedFormUpdates.length === 0) return;
    const defaultPath = await suggestOutputCopyPath(viewerDoc.path, '_filled');
    const dest = await pickSavePdfDestination(
      defaultPath,
      'Save Filled Form PDF Copy'
    );
    if (!dest) return;

    setSavingFilledForm(true);
    try {
      const outcome = await commitPdfEdits({
        request: {
          sourcePath: viewerDoc.path,
          password: viewerPasswordMemory ?? null,
          addedTexts: [],
          addedImages: [],
          annotations: [],
          formUpdates: modifiedFormUpdates,
          flattenForms: flattenOnViewerSave,
        },
        destinationPath: dest,
      });
      setSavedFormNotice(`Saved filled form copy to ${outcome.savedPath}`);
      setInitialFormValues(formValues);
    } catch (err) {
      setSavedFormNotice(`Could not save form: ${String(err)}`);
    } finally {
      setSavingFilledForm(false);
    }
  };

  const getEffectiveZoomScale = useCallback((): number => {
    if (fitMode === 'custom') return zoomScale;
    const activePageDim =
      viewerDoc?.pages[currentPage] ?? viewerDoc?.pages[0] ?? null;
    if (!activePageDim) return zoomScale;
    const isQuarter = viewRotation === 90 || viewRotation === 270;
    const baseCssW =
      ((isQuarter ? activePageDim.heightPts : activePageDim.widthPts) / 72) * 96;
    const baseCssH =
      ((isQuarter ? activePageDim.widthPts : activePageDim.heightPts) / 72) * 96;
    const availW = twoPageSpread
      ? Math.max(240, (viewportSize.width - 16) / 2)
      : Math.min(1150, viewportSize.width);
    if (fitMode === 'width') {
      return availW / Math.max(1, baseCssW);
    }
    return Math.min(
      availW / Math.max(1, baseCssW),
      viewportSize.height / Math.max(1, baseCssH)
    );
  }, [fitMode, zoomScale, viewerDoc, currentPage, viewportSize, twoPageSpread, viewRotation]);

  const adjustZoom = useCallback(
    (delta: number) => {
      const base = getEffectiveZoomScale();
      const next = Math.min(3.0, Math.max(0.4, Number((base + delta).toFixed(2))));
      setFitMode('custom');
      setZoomScale(next);
    },
    [getEffectiveZoomScale]
  );

  const stepSearchMatch = useCallback(
    (delta: number) => {
      if (findMatches.length === 0) return;
      const next =
        (activeMatchIdx + delta + findMatches.length) % findMatches.length;
      setActiveMatchIdx(next);
      scrollToActiveMatchRect(findMatches[next].pageIndex);
    },
    [findMatches, activeMatchIdx, scrollToActiveMatchRect]
  );

  const totalPages = viewerDoc?.pages.length ?? 0;

  // Keyboard shortcuts inside Viewer: navigation, zoom, search (Ctrl+F / F3 / Shift+F3)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const target = e.target as HTMLElement | null;
      const inEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.code === 'KeyP' || e.key.toLowerCase() === 'p')) {
        e.preventDefault();
        void handlePrint();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.code === 'KeyF' || e.key.toLowerCase() === 'f')) {
        e.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
        return;
      }

      if (e.key === 'F3') {
        e.preventDefault();
        if (!findOpen) {
          setFindOpen(true);
          if (findMatches.length > 0) {
            stepSearchMatch(e.shiftKey ? -1 : 1);
          } else {
            requestAnimationFrame(() => findInputRef.current?.focus());
          }
        } else {
          stepSearchMatch(e.shiftKey ? -1 : 1);
        }
        return;
      }

      if (e.key === 'Escape' && findOpen) {
        setFindOpen(false);
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        if (e.key === '+' || e.key === '=') {
          e.preventDefault();
          adjustZoom(0.15);
          return;
        }
        if (e.key === '-') {
          e.preventDefault();
          adjustZoom(-0.15);
          return;
        }
        if (e.key === '0') {
          e.preventDefault();
          setFitMode('width');
          return;
        }
      }

      if (inEditable || totalPages === 0 || viewerDoc?.needsPassword) return;

      const step = twoPageSpread ? 2 : 1;
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        scrollToPage(Math.max(0, currentPage - step));
      } else if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault();
        scrollToPage(Math.min(totalPages - 1, currentPage + step));
      } else if (e.key === 'Home') {
        e.preventDefault();
        scrollToPage(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        scrollToPage(totalPages - 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    findOpen,
    findMatches.length,
    stepSearchMatch,
    adjustZoom,
    totalPages,
    viewerDoc?.needsPassword,
    twoPageSpread,
    currentPage,
    scrollToPage,
    handlePrint,
  ]);

  // Run Ctrl+F search across open PDF
  useEffect(() => {
    if (
      !findOpen ||
      !viewerDoc ||
      viewerDoc.needsPassword ||
      !findQuery.trim()
    ) {
      setFindMatches([]);
      setActiveMatchIdx(0);
      return;
    }
    let cancelled = false;
    setFindSearching(true);

    const timer = setTimeout(() => {
      searchInPdf(viewerDoc.path, findQuery.trim(), viewerPasswordMemory, {
        matchCase: findMatchCase,
        wholeWord: findWholeWord,
      })
        .then((matches) => {
          if (cancelled) return;
          setFindMatches(matches);
          setFindSearching(false);
          if (matches.length > 0) {
            const bestIdx = Math.max(
              0,
              matches.findIndex((m) => m.pageIndex >= currentPage)
            );
            setActiveMatchIdx(bestIdx);
            scrollToActiveMatchRect(matches[bestIdx].pageIndex);
          } else {
            setActiveMatchIdx(0);
          }
        })
        .catch(() => {
          if (!cancelled) setFindSearching(false);
        });
    }, 150);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    findOpen,
    findQuery,
    findMatchCase,
    findWholeWord,
    viewerDoc?.path,
    viewerDoc?.needsPassword,
    viewerPasswordMemory,
  ]);

  // Group search matches by pageIndex for fast O(1) page overlay rendering
  const matchesByPage = useMemo(() => {
    const map = new Map<number, PageSearchOverlayMatch[]>();
    findMatches.forEach((m, globalIdx) => {
      const list = map.get(m.pageIndex) ?? [];
      list.push({ globalMatchIndex: globalIdx, match: m });
      map.set(m.pageIndex, list);
    });
    return map;
  }, [findMatches]);

  const handleVisiblePageChange = useCallback((idx: number) => {
    setCurrentPage(idx);
    setPageInputText(String(idx + 1));
  }, []);

  // Single shared IntersectionObserver tracks the dominant visible page
  useEffect(() => {
    const root = scrollContainerRef.current;
    if (
      !root ||
      !viewerDoc ||
      viewerDoc.needsPassword ||
      viewerDoc.pages.length === 0
    ) {
      return;
    }
    const ratios = new Map<number, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const idxStr = (entry.target as HTMLElement).dataset.pageIndex;
          if (idxStr === undefined) continue;
          const idx = Number(idxStr);
          if (entry.isIntersecting) {
            ratios.set(idx, entry.intersectionRatio);
          } else {
            ratios.delete(idx);
          }
        }
        let bestIdx = -1;
        let bestRatio = -1;
        for (const [idx, ratio] of ratios) {
          if (ratio > bestRatio) {
            bestRatio = ratio;
            bestIdx = idx;
          }
        }
        if (bestIdx >= 0) {
          handleVisiblePageChange(bestIdx);
        }
      },
      { root, threshold: [0.1, 0.35, 0.6, 0.85] }
    );

    for (const el of pageElementsRef.current.values()) {
      observer.observe(el);
    }
    return () => observer.disconnect();
  }, [
    viewerDoc?.path,
    viewerDoc?.pages.length,
    viewerDoc?.needsPassword,
    twoPageSpread,
    handleVisiblePageChange,
  ]);

  const adjustZoomRef = useRef(adjustZoom);
  adjustZoomRef.current = adjustZoom;

  // Bind non-passive wheel listener so Ctrl+Wheel zooms only the PDF canvas
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        adjustZoomRef.current(e.deltaY < 0 ? 0.12 : -0.12);
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [viewerDoc?.path]);

  const filteredBookmarks = useMemo(() => {
    if (!viewerDoc) return [];
    return filterBookmarkNodes(
      viewerDoc.bookmarks,
      bookmarkFilter.trim().toLowerCase()
    );
  }, [viewerDoc, bookmarkFilter]);

  const activeBookmarkKey = useMemo(
    () => findActiveBookmarkKey(filteredBookmarks, currentPage),
    [filteredBookmarks, currentPage]
  );

  const pageRows = useMemo(() => {
    if (!viewerDoc) return [];
    if (!twoPageSpread) {
      return viewerDoc.pages.map((p) => [p]);
    }
    const rows: PdfPageDimension[][] = [];
    for (let i = 0; i < viewerDoc.pages.length; i += 2) {
      rows.push(viewerDoc.pages.slice(i, i + 2));
    }
    return rows;
  }, [viewerDoc, twoPageSpread]);

  const handleToggleFavorite = async () => {
    if (!viewerDoc) return;
    try {
      const next = await toggleFavoritePdf(viewerDoc.path);
      setIsFavorite(next);
      bumpLibraryRefresh();
    } catch {
      // Ignore error on non-indexed external file if any
    }
  };

  if (viewerLoading && !viewerDoc) {
    return (
      <div className="h-full flex items-center justify-center text-xs text-slate-500">
        Opening PDF...
      </div>
    );
  }

  if (!viewerDoc) {
    return (
      <div className="h-full flex flex-col items-center justify-center p-8 text-center">
        <FileText className="w-10 h-10 text-slate-400 mb-3" />
        <p className="text-sm text-slate-600 dark:text-zinc-400">
          No PDF currently open.
        </p>
        <button
          type="button"
          onClick={() => navigate('hub')}
          className="mt-4 px-4 py-2 rounded-lg text-sm font-medium bg-rose-600 text-white"
        >
          Back to Tools
        </button>
      </div>
    );
  }

  const handlePasswordUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordInput) return;
    const pwd = passwordInput;
    setPasswordInput('');
    await openPdfInViewer(viewerDoc.path, {
      password: pwd,
      initialPage: viewerInitialPage,
      initialSearch: viewerInitialSearch,
    });
  };

  const computePageDisplaySize = (p: PdfPageDimension) => {
    const baseCssW = (p.widthPts / 72) * 96;
    const baseCssH = (p.heightPts / 72) * 96;
    const isQuarter = viewRotation === 90 || viewRotation === 270;
    const effW = isQuarter ? baseCssH : baseCssW;
    const effH = isQuarter ? baseCssW : baseCssH;
    const availW = twoPageSpread
      ? Math.max(240, (viewportSize.width - 16) / 2)
      : Math.min(1150, viewportSize.width);

    if (fitMode === 'width') {
      const s = availW / Math.max(1, effW);
      return { width: baseCssW * s, height: baseCssH * s };
    }
    if (fitMode === 'page') {
      const s = Math.min(availW / Math.max(1, effW), viewportSize.height / Math.max(1, effH));
      return { width: baseCssW * s, height: baseCssH * s };
    }
    return { width: baseCssW * zoomScale, height: baseCssH * zoomScale };
  };

  return (
    <div className="h-full flex flex-col overflow-hidden relative">
      {/* Responsive Viewer Toolbar */}
      <div className="min-h-12 px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shrink-0">
        {/* Left: Back + Drawer Toggle + Title + Quick Info/Favorite/Explorer */}
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <button
            type="button"
            onClick={() =>
              navigate(
                previousView && previousView !== 'viewer' ? previousView : 'hub'
              )
            }
            aria-label="Back"
            className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-slate-100 dark:hover:bg-zinc-800 shrink-0"
            title="Back (Alt+Left)"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>

          {!viewerDoc.needsPassword && totalPages > 0 && (
            <button
              type="button"
              onClick={() => setDrawerOpen((v) => !v)}
              aria-label="Toggle Page Thumbnails & Bookmarks"
              aria-expanded={drawerOpen}
              title="Toggle Page Thumbnails & Bookmarks"
              className={`p-1.5 rounded-lg transition-colors shrink-0 ${
                drawerOpen
                  ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                  : 'text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-slate-100 dark:hover:bg-zinc-800'
              }`}
            >
              <LayoutPanelLeft className="w-4 h-4" />
            </button>
          )}

          <div className="min-w-0 ml-0.5">
            <h2
              className="text-xs font-semibold truncate text-slate-900 dark:text-zinc-100 max-w-[160px] lg:max-w-[240px]"
              title={viewerDoc.fileName}
            >
              {viewerDoc.fileName}
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
              {formatFileSize(viewerDoc.fileSizeBytes)}
              {totalPages > 0
                ? ` • ${totalPages} page${totalPages === 1 ? '' : 's'}`
                : ''}
            </p>
          </div>

          <div className="flex items-center gap-0.5 ml-1 shrink-0">
            <button
              type="button"
              onClick={handleToggleFavorite}
              aria-label={
                isFavorite ? 'Remove from Favorites' : 'Add to Favorites'
              }
              aria-pressed={isFavorite}
              title={isFavorite ? 'Remove from Favorites' : 'Add to Favorites'}
              className={`p-1.5 rounded-lg transition-colors ${
                isFavorite
                  ? 'text-amber-500 hover:bg-amber-500/10'
                  : 'text-slate-400 hover:text-amber-500 hover:bg-slate-100 dark:hover:bg-zinc-800'
              }`}
            >
              <Star
                className="w-3.5 h-3.5"
                fill={isFavorite ? 'currentColor' : 'none'}
              />
            </button>
            <button
              type="button"
              onClick={() => void revealInExplorer(viewerDoc.path)}
              aria-label="Show in Windows File Explorer"
              title="Show in Windows File Explorer"
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-800 dark:hover:text-zinc-100 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors"
            >
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
            <div ref={infoPopoverRef} className="relative">
              <button
                type="button"
                onClick={() => setInfoOpen((v) => !v)}
                aria-label="Document Info"
                aria-expanded={infoOpen}
                title="Document Info"
                className={`p-1.5 rounded-lg transition-colors ${
                  infoOpen
                    ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                    : 'text-slate-400 hover:text-slate-800 dark:hover:text-zinc-100 hover:bg-slate-100 dark:hover:bg-zinc-800'
                }`}
              >
                <Info className="w-3.5 h-3.5" />
              </button>
              {infoOpen && (
                <div className="absolute left-0 top-full mt-1.5 w-72 p-3.5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 shadow-xl z-40 text-xs space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-slate-900 dark:text-zinc-100">
                      Document Info
                    </span>
                    <button
                      type="button"
                      onClick={() => setInfoOpen(false)}
                      aria-label="Close document info"
                      className="p-0.5 rounded text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <dl className="space-y-1.5 text-[11px]">
                    <div>
                      <dt className="text-slate-400">File Name</dt>
                      <dd className="font-medium text-slate-800 dark:text-zinc-200 break-words">
                        {viewerDoc.fileName}
                      </dd>
                    </div>
                    {viewerDoc.title && (
                      <div>
                        <dt className="text-slate-400">Title</dt>
                        <dd className="font-medium text-slate-800 dark:text-zinc-200 break-words">
                          {viewerDoc.title}
                        </dd>
                      </div>
                    )}
                    {viewerDoc.author && (
                      <div>
                        <dt className="text-slate-400">Author</dt>
                        <dd className="font-medium text-slate-800 dark:text-zinc-200 break-words">
                          {viewerDoc.author}
                        </dd>
                      </div>
                    )}
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <dt className="text-slate-400">Pages</dt>
                        <dd className="font-medium text-slate-800 dark:text-zinc-200 tabular-nums">
                          {totalPages}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-400">File Size</dt>
                        <dd className="font-medium text-slate-800 dark:text-zinc-200 tabular-nums">
                          {formatFileSize(viewerDoc.fileSizeBytes)}
                        </dd>
                      </div>
                    </div>
                    <div>
                      <dt className="text-slate-400">Protection</dt>
                      <dd className="font-medium text-slate-800 dark:text-zinc-200">
                        {viewerDoc.isEncrypted
                          ? 'Password-protected'
                          : 'Standard (unlocked)'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-400">Location</dt>
                      <dd className="text-slate-600 dark:text-zinc-400 break-all">
                        {viewerDoc.path}
                      </dd>
                    </div>
                  </dl>
                  <div className="pt-2 border-t border-slate-100 dark:border-zinc-800">
                    <button
                      type="button"
                      onClick={() => {
                        setInfoOpen(false);
                        openTool('metadata', [viewerDoc.path], viewerPasswordMemory);
                      }}
                      className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-medium bg-amber-500/10 hover:bg-amber-500/20 text-amber-700 dark:text-amber-300 transition-colors"
                    >
                      <ShieldCheck className="w-3.5 h-3.5" />
                      <span>Edit Metadata & Privacy</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Center: Page Stepper + Zoom + Reading Modes + Find */}
        {!viewerDoc.needsPassword && totalPages > 0 && (
          <div className="flex items-center gap-1.5 shrink-0">
            {/* Page Jumper */}
            <div className="inline-flex items-center gap-1 px-1.5 py-1 rounded-lg bg-slate-100 dark:bg-zinc-800 text-xs">
              <button
                type="button"
                disabled={currentPage <= 0}
                onClick={() =>
                  scrollToPage(
                    Math.max(0, currentPage - (twoPageSpread ? 2 : 1))
                  )
                }
                aria-label="Previous page"
                className="p-0.5 disabled:opacity-35 hover:text-rose-600"
                title="Previous page (Left / PageUp)"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <input
                type="text"
                aria-label="Current page number"
                value={pageInputText}
                onChange={(e) => setPageInputText(e.target.value)}
                onBlur={() => setPageInputText(String(currentPage + 1))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const parsed = parseInt(pageInputText, 10);
                    if (!Number.isNaN(parsed)) {
                      const target = Math.min(
                        totalPages - 1,
                        Math.max(0, parsed - 1)
                      );
                      scrollToPage(target);
                      setPageInputText(String(target + 1));
                    } else {
                      setPageInputText(String(currentPage + 1));
                    }
                  }
                }}
                className="w-8 text-center bg-transparent font-medium tabular-nums focus:outline-none"
              />
              <span className="text-slate-400">/ {totalPages}</span>
              <button
                type="button"
                disabled={currentPage >= totalPages - 1}
                onClick={() =>
                  scrollToPage(
                    Math.min(
                      totalPages - 1,
                      currentPage + (twoPageSpread ? 2 : 1)
                    )
                  )
                }
                aria-label="Next page"
                className="p-0.5 disabled:opacity-35 hover:text-rose-600"
                title="Next page (Right / PageDown)"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Zoom & Fit */}
            <div className="inline-flex items-center gap-0.5 px-1.5 py-1 rounded-lg bg-slate-100 dark:bg-zinc-800 text-xs">
              <button
                type="button"
                onClick={() => adjustZoom(-0.15)}
                aria-label="Zoom out"
                title="Zoom out (Ctrl+-)"
                className="p-0.5 hover:text-rose-600"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() =>
                  setFitMode((m) => (m === 'width' ? 'page' : 'width'))
                }
                title="Toggle Fit Width / Fit Page (Ctrl+0 resets Fit Width)"
                className="px-1.5 font-medium tabular-nums hover:text-rose-600 inline-flex items-center gap-1"
              >
                <Maximize2 className="w-3 h-3" />
                <span>
                  {fitMode === 'width'
                    ? 'Fit W'
                    : fitMode === 'page'
                      ? 'Fit P'
                      : `${Math.round(zoomScale * 100)}%`}
                </span>
              </button>
              <button
                type="button"
                onClick={() => adjustZoom(0.15)}
                aria-label="Zoom in"
                title="Zoom in (Ctrl++)"
                className="p-0.5 hover:text-rose-600"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Reading Modes: Spread, Rotate View, Dark Reading */}
            <div className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-slate-100 dark:bg-zinc-800">
              <button
                type="button"
                onClick={() => setTwoPageSpread((v) => !v)}
                aria-label="Toggle two-page spread"
                aria-pressed={twoPageSpread}
                title="Two-page spread"
                className={`p-1 rounded-md transition-colors ${
                  twoPageSpread
                    ? 'bg-white dark:bg-zinc-700 text-rose-600 dark:text-rose-400 shadow-2xs'
                    : 'text-slate-600 dark:text-zinc-300 hover:text-slate-900'
                }`}
              >
                <Columns2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() =>
                  setViewRotation(
                    (r) => (((r + 270) % 360) as 0 | 90 | 180 | 270)
                  )
                }
                aria-label="Rotate view left 90 degrees"
                title="Rotate view left (temporary)"
                className="p-1 rounded-md text-slate-600 dark:text-zinc-300 hover:text-slate-900 dark:hover:text-zinc-100 transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() =>
                  setViewRotation(
                    (r) => (((r + 90) % 360) as 0 | 90 | 180 | 270)
                  )
                }
                aria-label="Rotate view right 90 degrees"
                title="Rotate view right (temporary)"
                className="p-1 rounded-md text-slate-600 dark:text-zinc-300 hover:text-slate-900 dark:hover:text-zinc-100 transition-colors"
              >
                <RotateCw className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setDarkReadingMode((v) => !v)}
                aria-label="Toggle dark reading mode"
                aria-pressed={darkReadingMode}
                title="Dark reading mode (inverts bright pages)"
                className={`p-1 rounded-md transition-colors ${
                  darkReadingMode
                    ? 'bg-white dark:bg-zinc-700 text-rose-600 dark:text-rose-400 shadow-2xs'
                    : 'text-slate-600 dark:text-zinc-300 hover:text-slate-900'
                }`}
              >
                <Contrast className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Ctrl+F Toggle */}
            <button
              type="button"
              onClick={() => {
                setFindOpen((v) => !v);
                requestAnimationFrame(() => findInputRef.current?.focus());
              }}
              aria-label="Find in document"
              aria-expanded={findOpen}
              title="Find in document (Ctrl+F)"
              className={`p-1.5 rounded-lg transition-colors ${
                findOpen
                  ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                  : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:text-slate-900'
              }`}
            >
              <Search className="w-3.5 h-3.5" />
            </button>

            {/* Native Windows Print (Ctrl+P) */}
            <button
              type="button"
              disabled={printing}
              onClick={() => void handlePrint()}
              aria-label="Print PDF"
              title="Print PDF (Ctrl+P)"
              className="p-1.5 rounded-lg bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:text-slate-900 dark:hover:text-zinc-100 disabled:opacity-45 transition-colors"
            >
              <Printer className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Right: 1-Click Tool Handoff Strip */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() =>
              openTool('edit', [viewerDoc.path], viewerPasswordMemory)
            }
            aria-label="Edit PDF"
            title="Edit PDF"
            className="inline-flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-violet-500/15 hover:text-violet-700 dark:hover:text-violet-300 text-slate-700 dark:text-zinc-200 transition-colors"
          >
            <FilePenLine className="w-3.5 h-3.5 text-violet-600 dark:text-violet-400" />
            <span className="hidden xl:inline">Edit</span>
          </button>
          <button
            type="button"
            onClick={() =>
              openTool('organize', [viewerDoc.path], viewerPasswordMemory)
            }
            aria-label="Organize Pages"
            title="Organize Pages"
            className="inline-flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-sky-500/15 hover:text-sky-700 dark:hover:text-sky-300 text-slate-700 dark:text-zinc-200 transition-colors"
          >
            <LayoutPanelTop className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
            <span className="hidden xl:inline">Organize</span>
          </button>
          <button
            type="button"
            onClick={() =>
              openTool('split', [viewerDoc.path], viewerPasswordMemory)
            }
            aria-label="Split PDF"
            title="Split PDF"
            className="inline-flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-orange-500/15 hover:text-orange-700 dark:hover:text-orange-300 text-slate-700 dark:text-zinc-200 transition-colors"
          >
            <Scissors className="w-3.5 h-3.5 text-orange-600 dark:text-orange-400" />
            <span className="hidden xl:inline">Split</span>
          </button>
          <button
            type="button"
            onClick={() =>
              openTool('compress', [viewerDoc.path], viewerPasswordMemory)
            }
            aria-label="Compress PDF"
            title="Compress PDF"
            className="inline-flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-emerald-500/15 hover:text-emerald-700 dark:hover:text-emerald-300 text-slate-700 dark:text-zinc-200 transition-colors"
          >
            <FileDown className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            <span className="hidden xl:inline">Compress</span>
          </button>
        </div>
      </div>

      {/* Floating Ctrl+F Search Popover */}
      {findOpen && !viewerDoc.needsPassword && (
        <div className="absolute top-14 right-5 z-30 p-2 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 shadow-lg flex items-center gap-1 select-none">
          <Search className="w-3.5 h-3.5 text-slate-400 ml-1 shrink-0" />
          <input
            ref={findInputRef}
            type="text"
            dir="auto"
            aria-label="Find in PDF"
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                stepSearchMatch(e.shiftKey ? -1 : 1);
              } else if (e.key === 'Escape') {
                setFindOpen(false);
              }
            }}
            placeholder="Find in PDF..."
            autoFocus
            className="w-40 px-1.5 py-1 text-xs bg-transparent text-slate-900 dark:text-zinc-100 select-text focus:outline-none"
          />

          <button
            type="button"
            onClick={() => setFindMatchCase((v) => !v)}
            aria-label="Match case"
            aria-pressed={findMatchCase}
            title="Match case"
            className={`px-1.5 py-0.5 rounded text-[11px] font-semibold transition-colors ${
              findMatchCase
                ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                : 'text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200'
            }`}
          >
            Aa
          </button>
          <button
            type="button"
            onClick={() => setFindWholeWord((v) => !v)}
            aria-label="Whole word"
            aria-pressed={findWholeWord}
            title="Match whole word"
            className={`px-1.5 py-0.5 rounded text-[11px] font-semibold transition-colors ${
              findWholeWord
                ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                : 'text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200'
            }`}
          >
            W
          </button>

          <span
            className={`text-[11px] tabular-nums px-1 shrink-0 ${
              !findSearching && findQuery.trim() && findMatches.length === 0
                ? 'text-rose-600 dark:text-rose-400 font-medium'
                : 'text-slate-400'
            }`}
          >
            {findSearching
              ? '...'
              : findQuery.trim()
                ? findMatches.length === 0
                  ? 'No matches'
                  : `${activeMatchIdx + 1}/${findMatches.length}`
                : ''}
          </span>
          <button
            type="button"
            disabled={findMatches.length === 0}
            onClick={() => stepSearchMatch(-1)}
            aria-label="Previous match"
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35"
            title="Previous match (Shift+Enter / Shift+F3)"
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={findMatches.length === 0}
            onClick={() => stepSearchMatch(1)}
            aria-label="Next match"
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35"
            title="Next match (Enter / F3)"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setFindOpen(false)}
            aria-label="Close find bar"
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-400"
            title="Close (Esc)"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Conditional Form Save Bar */}
      {(modifiedFormUpdates.length > 0 || savedFormNotice) && (
        <div className="px-4 py-2 bg-sky-500/10 border-b border-sky-500/25 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          {modifiedFormUpdates.length > 0 ? (
            <>
              <span className="text-slate-800 dark:text-zinc-200 font-medium">
                {modifiedFormUpdates.length} form field
                {modifiedFormUpdates.length === 1 ? '' : 's'} modified
              </span>
              <div className="flex items-center gap-3">
                <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-zinc-200">
                  <input
                    type="checkbox"
                    checked={flattenOnViewerSave}
                    onChange={(e) => setFlattenOnViewerSave(e.target.checked)}
                    className="rounded accent-rose-600"
                  />
                  <span>Flatten fields</span>
                </label>
                <button
                  type="button"
                  disabled={savingFilledForm}
                  onClick={handleSaveFilledFormCopy}
                  className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg font-semibold bg-rose-600 hover:bg-rose-700 text-white"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>
                    {savingFilledForm ? 'Saving...' : 'Save Filled Copy...'}
                  </span>
                </button>
              </div>
            </>
          ) : (
            <div className="w-full flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-300 font-medium truncate">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{savedFormNotice}</span>
              </span>
              <button
                type="button"
                aria-label="Dismiss notice"
                onClick={() => setSavedFormNotice(null)}
                className="text-slate-400 hover:text-slate-700"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Main Body: Left Drawer + Page Canvas */}
      <div className="flex-1 flex overflow-hidden">
        {drawerOpen && !viewerDoc.needsPassword && totalPages > 0 && (
          <aside className="w-56 shrink-0 border-r border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-900/90 flex flex-col overflow-hidden">
            <div className="p-2 border-b border-slate-200 dark:border-zinc-800 grid grid-cols-2 gap-1 text-xs">
              <button
                type="button"
                onClick={() => setDrawerTab('thumbnails')}
                className={`py-1.5 rounded-md font-medium transition-colors ${
                  drawerTab === 'thumbnails'
                    ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-2xs'
                    : 'text-slate-500 dark:text-zinc-400'
                }`}
              >
                Pages
              </button>
              <button
                type="button"
                onClick={() => setDrawerTab('bookmarks')}
                className={`py-1.5 rounded-md font-medium inline-flex items-center justify-center gap-1 transition-colors ${
                  drawerTab === 'bookmarks'
                    ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-2xs'
                    : 'text-slate-500 dark:text-zinc-400'
                }`}
              >
                <BookOpen className="w-3 h-3" />
                <span>Outline</span>
              </button>
            </div>

            {drawerTab === 'bookmarks' && viewerDoc.bookmarks.length > 0 && (
              <div className="p-2 border-b border-slate-200 dark:border-zinc-800 space-y-1.5">
                <input
                  type="text"
                  dir="auto"
                  aria-label="Filter bookmarks"
                  value={bookmarkFilter}
                  onChange={(e) => setBookmarkFilter(e.target.value)}
                  placeholder="Filter outline..."
                  className="w-full px-2 py-1 rounded-md text-xs bg-white dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 focus:outline-none focus:border-rose-500"
                />
                <div className="flex items-center justify-between text-[11px] px-0.5">
                  <button
                    type="button"
                    onClick={() =>
                      setBookmarkExpandOverride((prev) => ({
                        expanded: true,
                        tick: (prev?.tick ?? 0) + 1,
                      }))
                    }
                    className="text-slate-500 hover:text-slate-800 dark:hover:text-zinc-200"
                  >
                    Expand all
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setBookmarkExpandOverride((prev) => ({
                        expanded: false,
                        tick: (prev?.tick ?? 0) + 1,
                      }))
                    }
                    className="text-slate-500 hover:text-slate-800 dark:hover:text-zinc-200"
                  >
                    Collapse all
                  </button>
                </div>
              </div>
            )}

            <div className="flex-1 overflow-y-auto p-2">
              {drawerTab === 'thumbnails' ? (
                <div className="space-y-2">
                  {viewerDoc.pages.map((p) => (
                    <SidebarThumbnailItem
                      key={p.pageIndex}
                      docPath={viewerDoc.path}
                      password={viewerPasswordMemory}
                      pageIndex={p.pageIndex}
                      active={currentPage === p.pageIndex}
                      onClick={() => scrollToPage(p.pageIndex)}
                    />
                  ))}
                </div>
              ) : viewerDoc.bookmarks.length === 0 ? (
                <p className="p-4 text-center text-xs text-slate-400">
                  No bookmarks in this PDF.
                </p>
              ) : filteredBookmarks.length === 0 ? (
                <p className="p-4 text-center text-xs text-slate-400">
                  No matching bookmarks.
                </p>
              ) : (
                <div className="space-y-0.5">
                  {filteredBookmarks.map((bm, idx) => (
                    <BookmarkTreeItem
                      key={`root/${idx}`}
                      node={bm}
                      nodeKey={`root/${idx}`}
                      depth={0}
                      activeKey={activeBookmarkKey}
                      expandOverride={bookmarkExpandOverride}
                      onJumpPage={scrollToPage}
                    />
                  ))}
                </div>
              )}
            </div>
          </aside>
        )}

        {/* Continuous Page Viewport */}
        <div
          ref={scrollContainerRef}
          className="flex-1 overflow-auto bg-slate-200/70 dark:bg-zinc-950 p-6"
        >
          {viewerDoc.needsPassword ? (
            <div className="h-full flex items-center justify-center">
              <form
                onSubmit={handlePasswordUnlock}
                className="w-full max-w-sm p-6 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-sm"
              >
                <div className="w-10 h-10 rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400 flex items-center justify-center mb-4">
                  <Lock className="w-5 h-5" />
                </div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-zinc-100">
                  Password-Protected PDF
                </h3>
                <p className="mt-1 text-xs text-slate-500 dark:text-zinc-400">
                  Enter the password to open this document.
                </p>
                {viewerDoc.errorMessage && (
                  <p className="mt-2 text-xs text-rose-600 dark:text-rose-400">
                    {viewerDoc.errorMessage}
                  </p>
                )}
                <div className="mt-4 relative">
                  <KeyRound className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="password"
                    value={passwordInput}
                    onChange={(e) => setPasswordInput(e.target.value)}
                    placeholder="Document password"
                    autoFocus
                    className="w-full pl-9 pr-3 py-2 rounded-lg text-sm bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 focus:outline-none focus:ring-2 focus:ring-rose-500/40"
                  />
                </div>
                <button
                  type="submit"
                  className="mt-4 w-full py-2 rounded-lg text-sm font-medium bg-rose-600 hover:bg-rose-700 text-white transition-colors"
                >
                  Unlock PDF
                </button>
              </form>
            </div>
          ) : viewerDoc.errorMessage ? (
            <div className="h-full flex items-center justify-center">
              <div className="max-w-md p-6 rounded-xl bg-white dark:bg-zinc-900 border border-rose-500/30 text-center">
                <p className="text-sm font-semibold text-rose-600 dark:text-rose-400">
                  Could Not Open PDF
                </p>
                <p className="mt-1.5 text-xs text-slate-500 dark:text-zinc-400">
                  {viewerDoc.errorMessage}
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-5">
              {pageRows.map((row, rowIdx) => (
                <div
                  key={rowIdx}
                  className="flex items-start justify-center gap-4"
                >
                  {row.map((p) => {
                    const { width, height } = computePageDisplaySize(p);
                    return (
                      <PdfPageSlot
                        key={`${viewerDoc.path}-${p.pageIndex}`}
                        docPath={viewerDoc.path}
                        password={viewerPasswordMemory}
                        page={p}
                        displayWidthPx={width}
                        displayHeightPx={height}
                        viewRotation={viewRotation}
                        darkReadingMode={darkReadingMode}
                        inRenderWindow={
                          Math.abs(p.pageIndex - currentPage) <=
                          VIEWER_RENDER_WINDOW_RADIUS
                        }
                        pageMatches={
                          matchesByPage.get(p.pageIndex) ?? EMPTY_PAGE_MATCHES
                        }
                        activeGlobalMatchIndex={activeMatchIdx}
                        pageFormFields={
                          formFieldsByPage.get(p.pageIndex) ?? EMPTY_PAGE_FORMS
                        }
                        formValues={formValues}
                        onUpdateFormField={handleUpdateViewerFormField}
                        registerPageEl={registerPageEl}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      <ToastBanner message={viewerToast} onDismiss={dismissViewerToast} />
    </div>
  );
}

export function ViewerShell() {
  const viewerTabs = useAppStore((s) => s.viewerTabs);
  const activeViewerTabId = useAppStore((s) => s.activeViewerTabId);
  const switchViewerTab = useAppStore((s) => s.switchViewerTab);
  const closeViewerTab = useAppStore((s) => s.closeViewerTab);
  const openNewViewerTabViaDialog = useAppStore(
    (s) => s.openNewViewerTabViaDialog
  );
  const navigate = useAppStore((s) => s.navigate);

  const activeTab =
    viewerTabs.find((t) => t.id === activeViewerTabId) ?? viewerTabs[0] ?? null;

  const openDialogBusyRef = useRef(false);

  // Multi-tab keyboard shortcuts: Ctrl+Tab / Ctrl+Shift+Tab, Ctrl+W, Ctrl+O
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.key === 'Tab' && viewerTabs.length > 1 && activeTab) {
        e.preventDefault();
        const curIdx = viewerTabs.findIndex((t) => t.id === activeTab.id);
        const delta = e.shiftKey ? -1 : 1;
        const nextIdx =
          (curIdx + delta + viewerTabs.length) % viewerTabs.length;
        switchViewerTab(viewerTabs[nextIdx].id);
        return;
      }
      const lower = e.key.toLowerCase();
      if ((e.code === 'KeyW' || lower === 'w') && activeTab && !e.repeat) {
        e.preventDefault();
        closeViewerTab(activeTab.id);
        return;
      }
      if (
        (e.code === 'KeyO' || lower === 'o') &&
        !e.repeat &&
        !openDialogBusyRef.current
      ) {
        e.preventDefault();
        openDialogBusyRef.current = true;
        void openNewViewerTabViaDialog().finally(() => {
          openDialogBusyRef.current = false;
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    viewerTabs,
    activeTab,
    switchViewerTab,
    closeViewerTab,
    openNewViewerTabViaDialog,
  ]);

  if (!activeTab) {
    return (
      <div className="h-full flex flex-col items-center justify-center p-8 text-center">
        <FileText className="w-10 h-10 text-slate-400 mb-3" />
        <p className="text-sm text-slate-600 dark:text-zinc-400">
          No PDF currently open.
        </p>
        <button
          type="button"
          onClick={() => navigate('hub')}
          className="mt-4 px-4 py-2 rounded-lg text-sm font-medium bg-rose-600 text-white"
        >
          Back to Tools
        </button>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <ViewerTabBar
        tabs={viewerTabs}
        activeTabId={activeTab.id}
        onSelectTab={switchViewerTab}
        onCloseTab={closeViewerTab}
        onOpenNewTab={() => void openNewViewerTabViaDialog()}
      />
      <div className="flex-1 min-h-0 overflow-hidden">
        <ViewerDocumentPane
          key={`${activeTab.id}:${activeTab.reloadNonce}`}
          tab={activeTab}
        />
      </div>
    </div>
  );
}
