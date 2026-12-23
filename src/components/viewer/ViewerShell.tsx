import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  FileDown,
  FilePenLine,
  FileText,
  KeyRound,
  LayoutPanelLeft,
  LayoutPanelTop,
  Lock,
  Maximize2,
  Minus,
  Plus,
  Save,
  Scissors,
  Search,
  X,
} from 'lucide-react';
import {
  commitPdfEdits,
  inspectPdfFormFields,
  pickSavePdfDestination,
  renderPdfPageBlobUrl,
  searchInPdf,
  suggestOutputCopyPath,
} from '../../lib/ipc';
import type {
  FormFieldUpdateOp,
  InDocSearchMatch,
  PdfBookmarkNode,
  PdfFormFieldInfo,
  PdfPageDimension,
} from '../../lib/types';
import { useAppStore } from '../../stores/appStore';
import { formatFileSize } from '../browser/QuickPreviewPane';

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
  scrollRootRef: React.RefObject<HTMLDivElement | null>;
  pageMatches: PageSearchOverlayMatch[];
  activeGlobalMatchIndex: number;
  pageFormFields: PdfFormFieldInfo[];
  formValues: Record<string, { textValue: string; checked: boolean }>;
  onUpdateFormField: (
    field: PdfFormFieldInfo,
    next: { textValue: string; checked: boolean }
  ) => void;
  registerPageEl: (pageIndex: number, el: HTMLDivElement | null) => void;
  onPageVisible: (pageIndex: number) => void;
}

function PdfPageSlot({
  docPath,
  password,
  page,
  displayWidthPx,
  displayHeightPx,
  scrollRootRef,
  pageMatches,
  activeGlobalMatchIndex,
  pageFormFields,
  formValues,
  onUpdateFormField,
  registerPageEl,
  onPageVisible,
}: PdfPageSlotProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [nearViewport, setNearViewport] = useState(page.pageIndex < 2);
  const [imgUrl, setImgUrl] = useState<string | null>(null);

  const setRef = useCallback(
    (el: HTMLDivElement | null) => {
      containerRef.current = el;
      registerPageEl(page.pageIndex, el);
    },
    [page.pageIndex, registerPageEl]
  );

  // Lazy pre-render observer (650px margin ahead/behind viewport) + current-page tracker
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const preloadObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setNearViewport(true);
          }
        }
      },
      {
        root: scrollRootRef.current,
        rootMargin: '650px 0px',
      }
    );

    const activeObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio >= 0.45) {
            onPageVisible(page.pageIndex);
          }
        }
      },
      {
        root: scrollRootRef.current,
        threshold: [0.45],
      }
    );

    preloadObserver.observe(el);
    activeObserver.observe(el);
    return () => {
      preloadObserver.disconnect();
      activeObserver.disconnect();
    };
  }, [page.pageIndex, scrollRootRef, onPageVisible]);

  // Render crisp high-DPI bitmap when near viewport or when zoom changes (debounced 90ms)
  useEffect(() => {
    if (!nearViewport) return;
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
          setImgUrl((prevUrl) => {
            if (prevUrl) URL.revokeObjectURL(prevUrl);
            return newUrl;
          });
        })
        .catch(() => {});
    }, 80);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [nearViewport, docPath, page.pageIndex, displayWidthPx, password]);

  // Cleanup final blob URL on unmount
  useEffect(() => {
    return () => {
      setImgUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
    };
  }, []);

  return (
    <div
      ref={setRef}
      style={{
        width: `${Math.round(displayWidthPx)}px`,
        height: `${Math.round(displayHeightPx)}px`,
      }}
      className="relative mx-auto bg-white shadow-md rounded-xs overflow-hidden select-none border border-slate-200/80 dark:border-zinc-800 shrink-0"
    >
      {imgUrl ? (
        <img
          src={imgUrl}
          alt={`Page ${page.pageIndex + 1}`}
          draggable={false}
          className="w-full h-full block object-fill"
        />
      ) : (
        <div className="w-full h-full flex items-center justify-center text-xs text-slate-400">
          Page {page.pageIndex + 1}
        </div>
      )}

      {/* Ctrl+F Search Match Highlight Overlays */}
      {pageMatches.map(({ globalMatchIndex, match }) => {
        const isCurrent = globalMatchIndex === activeGlobalMatchIndex;
        return match.rects.map((r, rIdx) => (
          <div
            key={`${globalMatchIndex}-${rIdx}`}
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
      {pageFormFields.map((field) => {
        const state = formValues[field.widgetId] ?? {
          textValue: field.textValue,
          checked: field.checked,
        };
        return (
          <div
            key={field.widgetId}
            style={{
              left: `${field.rect.left * 100}%`,
              top: `${field.rect.top * 100}%`,
              width: `${field.rect.width * 100}%`,
              height: `${field.rect.height * 100}%`,
            }}
            title={field.fieldName || 'Interactive form field'}
            className="absolute z-15 bg-sky-500/10 hover:bg-sky-500/18 ring-1 ring-sky-500/40 focus-within:ring-2 focus-within:ring-rose-500 focus-within:bg-white/95 rounded-[2px] flex items-center"
          >
            {field.fieldKind === 'checkbox' ? (
              <input
                type="checkbox"
                disabled={field.readOnly}
                checked={state.checked}
                onChange={(e) =>
                  onUpdateFormField(field, {
                    ...state,
                    checked: e.target.checked,
                  })
                }
                className="w-full h-full accent-rose-600 cursor-pointer m-0"
              />
            ) : field.fieldKind === 'radio' ? (
              <input
                type="radio"
                disabled={field.readOnly}
                name={`viewer_radio_${field.fieldName}`}
                checked={state.checked}
                onChange={() =>
                  onUpdateFormField(field, {
                    ...state,
                    checked: true,
                  })
                }
                className="w-full h-full accent-rose-600 cursor-pointer m-0"
              />
            ) : field.fieldKind === 'combo' || field.fieldKind === 'list' ? (
              <select
                disabled={field.readOnly}
                value={state.textValue}
                onChange={(e) =>
                  onUpdateFormField(field, {
                    ...state,
                    textValue: e.target.value,
                  })
                }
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
                onChange={(e) =>
                  onUpdateFormField(field, {
                    ...state,
                    textValue: e.target.value,
                  })
                }
                className="w-full h-full p-1 text-xs bg-transparent text-slate-900 resize-none focus:outline-none"
              />
            ) : (
              <input
                type="text"
                disabled={field.readOnly}
                value={state.textValue}
                onChange={(e) =>
                  onUpdateFormField(field, {
                    ...state,
                    textValue: e.target.value,
                  })
                }
                className="w-full h-full px-1 text-xs bg-transparent text-slate-900 focus:outline-none"
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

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
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let created: string | null = null;

    renderPdfPageBlobUrl(docPath, pageIndex, 170, password)
      .then((u) => {
        if (cancelled) {
          URL.revokeObjectURL(u);
          return;
        }
        created = u;
        setThumbUrl(u);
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
      className={`w-full p-2 rounded-lg flex flex-col items-center gap-1.5 transition-colors ${
        active
          ? 'bg-rose-500/15 ring-1 ring-rose-500'
          : 'hover:bg-slate-200/60 dark:hover:bg-zinc-800/70'
      }`}
    >
      <div className="w-28 aspect-[1/1.38] bg-white rounded-xs border border-slate-200 dark:border-zinc-700 overflow-hidden flex items-center justify-center shadow-2xs">
        {thumbUrl ? (
          <img
            src={thumbUrl}
            alt={`Thumbnail ${pageIndex + 1}`}
            className="w-full h-full object-contain"
          />
        ) : (
          <span className="text-[10px] text-slate-400">{pageIndex + 1}</span>
        )}
      </div>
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

function BookmarkTreeItem({
  node,
  depth,
  onJumpPage,
}: {
  node: PdfBookmarkNode;
  depth: number;
  onJumpPage: (pageIndex: number) => void;
}) {
  const [expanded, setExpanded] = useState(depth < 1);
  const hasChildren = node.children.length > 0;

  return (
    <div>
      <div
        style={{ paddingLeft: `${depth * 12 + 8}px` }}
        className="flex items-center gap-1 py-1 pr-2 rounded-md hover:bg-slate-200/60 dark:hover:bg-zinc-800/70 text-xs"
      >
        {hasChildren ? (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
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
          className="flex-1 text-left truncate text-slate-700 dark:text-zinc-200 disabled:opacity-50"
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
              key={`${child.title}-${idx}`}
              node={child}
              depth={depth + 1}
              onJumpPage={onJumpPage}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function ViewerShell() {
  const viewerDoc = useAppStore((s) => s.viewerDoc);
  const viewerLoading = useAppStore((s) => s.viewerLoading);
  const viewerPasswordMemory = useAppStore((s) => s.viewerPasswordMemory);
  const viewerInitialPage = useAppStore((s) => s.viewerInitialPage);
  const viewerInitialSearch = useAppStore((s) => s.viewerInitialSearch);
  const previousView = useAppStore((s) => s.preViewerView);
  const navigate = useAppStore((s) => s.navigate);
  const openTool = useAppStore((s) => s.openTool);
  const openPdfInViewer = useAppStore((s) => s.openPdfInViewer);

  const [passwordInput, setPasswordInput] = useState('');

  // Zoom & layout state
  const [zoomScale, setZoomScale] = useState(1.15);
  const [fitMode, setFitMode] = useState<'custom' | 'width' | 'page'>('width');
  const [viewportSize, setViewportSize] = useState({ width: 900, height: 700 });
  const [currentPage, setCurrentPage] = useState(0);
  const [pageInputText, setPageInputText] = useState('1');

  // Left drawer (Thumbnails / Bookmarks)
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<'thumbnails' | 'bookmarks'>(
    'thumbnails'
  );

  // Ctrl+F in-document search state
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findMatches, setFindMatches] = useState<InDocSearchMatch[]>([]);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const [findSearching, setFindSearching] = useState(false);

  // In-viewer form field state
  const [formFields, setFormFields] = useState<PdfFormFieldInfo[]>([]);
  const [initialFormValues, setInitialFormValues] = useState<
    Record<string, { textValue: string; checked: boolean }>
  >({});
  const [formValues, setFormValues] = useState<
    Record<string, { textValue: string; checked: boolean }>
  >({});
  const [flattenOnViewerSave, setFlattenOnViewerSave] = useState(false);
  const [savingFilledForm, setSavingFilledForm] = useState(false);
  const [savedFormNotice, setSavedFormNotice] = useState<string | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const pageElementsRef = useRef<Map<number, HTMLDivElement>>(new Map());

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

  // Apply initial page & initial search when opening a document
  useEffect(() => {
    if (!viewerDoc || viewerDoc.needsPassword || viewerDoc.pages.length === 0) {
      return;
    }
    const target = Math.min(
      viewerDoc.pages.length - 1,
      Math.max(0, viewerInitialPage)
    );
    setCurrentPage(target);
    setPageInputText(String(target + 1));

    if (viewerInitialSearch.trim()) {
      setFindOpen(true);
      setFindQuery(viewerInitialSearch.trim());
    } else {
      setFindOpen(false);
      setFindQuery('');
      setFindMatches([]);
    }

    if (target > 0) {
      requestAnimationFrame(() => {
        scrollToPage(target);
      });
    }
  }, [
    viewerDoc?.path,
    viewerDoc?.needsPassword,
    viewerDoc?.pages.length,
    viewerInitialPage,
    viewerInitialSearch,
    scrollToPage,
  ]);

  // Inspect interactive form fields when opening a document
  useEffect(() => {
    setSavedFormNotice(null);
    if (!viewerDoc || viewerDoc.needsPassword || viewerDoc.errorMessage) {
      setFormFields([]);
      setInitialFormValues({});
      setFormValues({});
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
  }, [viewerDoc?.path, viewerDoc?.needsPassword, viewerDoc?.errorMessage, viewerPasswordMemory]);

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

  // Keyboard shortcuts inside Viewer: Ctrl+F & Ctrl+MouseWheel zoom
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
      } else if (e.key === 'Escape' && findOpen) {
        setFindOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [findOpen]);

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
      searchInPdf(viewerDoc.path, findQuery.trim(), viewerPasswordMemory)
        .then((matches) => {
          if (cancelled) return;
          setFindMatches(matches);
          setFindSearching(false);
          if (matches.length > 0) {
            // Prefer first match on or after currentPage
            const bestIdx = Math.max(
              0,
              matches.findIndex((m) => m.pageIndex >= currentPage)
            );
            setActiveMatchIdx(bestIdx);
            scrollToPage(matches[bestIdx].pageIndex);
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
  }, [findOpen, findQuery, viewerDoc?.path, viewerDoc?.needsPassword, viewerPasswordMemory]);

  const stepSearchMatch = (delta: number) => {
    if (findMatches.length === 0) return;
    const next =
      (activeMatchIdx + delta + findMatches.length) % findMatches.length;
    setActiveMatchIdx(next);
    scrollToPage(findMatches[next].pageIndex);
  };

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

  const getEffectiveZoomScale = useCallback((): number => {
    if (fitMode === 'custom') return zoomScale;
    const activePageDim =
      viewerDoc?.pages[currentPage] ?? viewerDoc?.pages[0] ?? null;
    if (!activePageDim) return zoomScale;
    const baseCssW = (activePageDim.widthPts / 72) * 96;
    const baseCssH = (activePageDim.heightPts / 72) * 96;
    if (fitMode === 'width') {
      return Math.min(1150, viewportSize.width) / Math.max(1, baseCssW);
    }
    return Math.min(
      viewportSize.width / Math.max(1, baseCssW),
      viewportSize.height / Math.max(1, baseCssH)
    );
  }, [fitMode, zoomScale, viewerDoc, currentPage, viewportSize]);

  const adjustZoom = useCallback(
    (delta: number) => {
      const base = getEffectiveZoomScale();
      const next = Math.min(3.0, Math.max(0.5, Number((base + delta).toFixed(2))));
      setFitMode('custom');
      setZoomScale(next);
    },
    [getEffectiveZoomScale]
  );

  const adjustZoomRef = useRef(adjustZoom);
  adjustZoomRef.current = adjustZoom;

  // Bind non-passive wheel listener so Ctrl+Wheel zooms only the PDF canvas, not WebView2 chrome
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

  const totalPages = viewerDoc.pages.length;

  const computePageDisplaySize = (p: PdfPageDimension) => {
    const baseCssW = (p.widthPts / 72) * 96;
    const baseCssH = (p.heightPts / 72) * 96;
    if (fitMode === 'width') {
      const w = Math.min(1150, viewportSize.width);
      return { width: w, height: w * (p.heightPts / p.widthPts) };
    }
    if (fitMode === 'page') {
      const scaleW = viewportSize.width / baseCssW;
      const scaleH = viewportSize.height / baseCssH;
      const s = Math.min(scaleW, scaleH);
      return { width: baseCssW * s, height: baseCssH * s };
    }
    return { width: baseCssW * zoomScale, height: baseCssH * zoomScale };
  };

  return (
    <div className="h-full flex flex-col overflow-hidden relative">
      {/* Minimal Single-Row Viewer Toolbar */}
      <div className="h-12 px-3.5 flex items-center justify-between gap-3 border-b border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shrink-0">
        {/* Left: Back + Drawer Toggle + Title */}
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <button
            type="button"
            onClick={() =>
              navigate(
                previousView && previousView !== 'viewer' ? previousView : 'hub'
              )
            }
            className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-slate-100 dark:hover:bg-zinc-800"
            title="Back"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>

          {!viewerDoc.needsPassword && totalPages > 0 && (
            <button
              type="button"
              onClick={() => setDrawerOpen((v) => !v)}
              title="Toggle Page Thumbnails & Bookmarks"
              className={`p-1.5 rounded-lg transition-colors ${
                drawerOpen
                  ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                  : 'text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-slate-100 dark:hover:bg-zinc-800'
              }`}
            >
              <LayoutPanelLeft className="w-4 h-4" />
            </button>
          )}

          <div className="min-w-0 ml-1">
            <h2 className="text-xs font-semibold truncate text-slate-900 dark:text-zinc-100">
              {viewerDoc.fileName}
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
              {formatFileSize(viewerDoc.fileSizeBytes)}
              {totalPages > 0
                ? ` • ${totalPages} page${totalPages === 1 ? '' : 's'}`
                : ''}
            </p>
          </div>
        </div>

        {/* Center: Page Stepper + Zoom Controls */}
        {!viewerDoc.needsPassword && totalPages > 0 && (
          <div className="flex items-center gap-2 shrink-0">
            {/* Page Jumper */}
            <div className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-100 dark:bg-zinc-800 text-xs">
              <button
                type="button"
                disabled={currentPage <= 0}
                onClick={() => scrollToPage(currentPage - 1)}
                className="p-0.5 disabled:opacity-35 hover:text-rose-600"
                title="Previous page"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <input
                type="text"
                value={pageInputText}
                onChange={(e) => setPageInputText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const parsed = parseInt(pageInputText, 10);
                    if (!Number.isNaN(parsed)) {
                      scrollToPage(
                        Math.min(totalPages - 1, Math.max(0, parsed - 1))
                      );
                    }
                  }
                }}
                className="w-8 text-center bg-transparent font-medium tabular-nums focus:outline-none"
              />
              <span className="text-slate-400">/ {totalPages}</span>
              <button
                type="button"
                disabled={currentPage >= totalPages - 1}
                onClick={() => scrollToPage(currentPage + 1)}
                className="p-0.5 disabled:opacity-35 hover:text-rose-600"
                title="Next page"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Zoom & Fit */}
            <div className="inline-flex items-center gap-1 px-1.5 py-1 rounded-lg bg-slate-100 dark:bg-zinc-800 text-xs">
              <button
                type="button"
                onClick={() => adjustZoom(-0.15)}
                title="Zoom out"
                className="p-0.5 hover:text-rose-600"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() =>
                  setFitMode((m) => (m === 'width' ? 'page' : 'width'))
                }
                title="Toggle Fit Width / Fit Page"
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
                title="Zoom in"
                className="p-0.5 hover:text-rose-600"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Ctrl+F Toggle */}
            <button
              type="button"
              onClick={() => {
                setFindOpen((v) => !v);
                requestAnimationFrame(() => findInputRef.current?.focus());
              }}
              title="Find in document (Ctrl+F)"
              className={`p-1.5 rounded-lg transition-colors ${
                findOpen
                  ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                  : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:text-slate-900'
              }`}
            >
              <Search className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Right: 1-Click Tool Handoff Strip */}
        <div className="flex items-center gap-1.5 shrink-0 flex-1 justify-end">
          <button
            type="button"
            onClick={() => openTool('edit', [viewerDoc.path], viewerPasswordMemory)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-violet-500/15 hover:text-violet-700 dark:hover:text-violet-300 text-slate-700 dark:text-zinc-200 transition-colors"
          >
            <FilePenLine className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Edit</span>
          </button>
          <button
            type="button"
            onClick={() =>
              openTool('organize', [viewerDoc.path], viewerPasswordMemory)
            }
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-sky-500/15 hover:text-sky-700 dark:hover:text-sky-300 text-slate-700 dark:text-zinc-200 transition-colors"
          >
            <LayoutPanelTop className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Organize</span>
          </button>
          <button
            type="button"
            onClick={() => openTool('split', [viewerDoc.path], viewerPasswordMemory)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-orange-500/15 hover:text-orange-700 dark:hover:text-orange-300 text-slate-700 dark:text-zinc-200 transition-colors"
          >
            <Scissors className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Split</span>
          </button>
          <button
            type="button"
            onClick={() =>
              openTool('compress', [viewerDoc.path], viewerPasswordMemory)
            }
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-emerald-500/15 hover:text-emerald-700 dark:hover:text-emerald-300 text-slate-700 dark:text-zinc-200 transition-colors"
          >
            <FileDown className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Compress</span>
          </button>
        </div>
      </div>

      {/* Floating Ctrl+F Search Popover */}
      {findOpen && !viewerDoc.needsPassword && (
        <div className="absolute top-14 right-5 z-30 p-2 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 shadow-lg flex items-center gap-1.5">
          <Search className="w-3.5 h-3.5 text-slate-400 ml-1.5 shrink-0" />
          <input
            ref={findInputRef}
            type="text"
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
            className="w-44 px-1.5 py-1 text-xs bg-transparent text-slate-900 dark:text-zinc-100 focus:outline-none"
          />
          <span className="text-[11px] text-slate-400 tabular-nums px-1 shrink-0">
            {findSearching
              ? '...'
              : findQuery.trim()
                ? `${findMatches.length === 0 ? 0 : activeMatchIdx + 1}/${findMatches.length}`
                : ''}
          </span>
          <button
            type="button"
            disabled={findMatches.length === 0}
            onClick={() => stepSearchMatch(-1)}
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35"
            title="Previous match (Shift+Enter)"
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={findMatches.length === 0}
            onClick={() => stepSearchMatch(1)}
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35"
            title="Next match (Enter)"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setFindOpen(false)}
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
              ) : (
                <div className="space-y-0.5">
                  {viewerDoc.bookmarks.map((bm, idx) => (
                    <BookmarkTreeItem
                      key={`${bm.title}-${idx}`}
                      node={bm}
                      depth={0}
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
              {viewerDoc.pages.map((p) => {
                const { width, height } = computePageDisplaySize(p);
                return (
                  <PdfPageSlot
                    key={`${viewerDoc.path}-${p.pageIndex}`}
                    docPath={viewerDoc.path}
                    password={viewerPasswordMemory}
                    page={p}
                    displayWidthPx={width}
                    displayHeightPx={height}
                    scrollRootRef={scrollContainerRef}
                    pageMatches={matchesByPage.get(p.pageIndex) ?? []}
                    activeGlobalMatchIndex={activeMatchIdx}
                    pageFormFields={formFieldsByPage.get(p.pageIndex) ?? []}
                    formValues={formValues}
                    onUpdateFormField={handleUpdateViewerFormField}
                    registerPageEl={registerPageEl}
                    onPageVisible={handleVisiblePageChange}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
