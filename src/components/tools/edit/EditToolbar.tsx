import type { RefObject } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Eraser,
  Highlighter,
  ImagePlus,
  LayoutPanelLeft,
  Maximize2,
  Minus,
  MousePointer,
  PenTool,
  Plus,
  Redo2,
  Save,
  Type,
  Undo2,
} from 'lucide-react';
import type { PdfDocumentInfo } from '../../../lib/types';
import {
  ALL_MARKUP_TOOLS,
  MARKUP_GROUPS,
  type EditorPrimaryMode,
  type MarkupSubTool,
} from './types';

interface EditToolbarProps {
  docInfo: PdfDocumentInfo | null;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  activePage: number;
  totalPages: number;
  onPrevPage: () => void;
  onNextPage: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  mode: EditorPrimaryMode;
  onSelectMode: (mode: EditorPrimaryMode) => void;
  formFieldCount: number;
  onOpenSignatureModal: () => void;
  onInsertLocalImage: () => void;
  markupTool: MarkupSubTool;
  markupMenuOpen: boolean;
  onToggleMarkupMenu: () => void;
  onChooseMarkupTool: (tool: MarkupSubTool) => void;
  markupMenuRef: RefObject<HTMLDivElement | null>;
  fitMode: 'width' | 'page' | 'custom';
  effectiveZoom: number;
  onZoomDelta: (delta: number) => void;
  onToggleFitMode: () => void;
  saving: boolean;
  onConfirmReplace: () => void;
  onSaveAsCopy: () => void;
  onBackToTools: () => void;
}

export function EditToolbar({
  docInfo,
  sidebarOpen,
  onToggleSidebar,
  activePage,
  totalPages,
  onPrevPage,
  onNextPage,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  mode,
  onSelectMode,
  formFieldCount,
  onOpenSignatureModal,
  onInsertLocalImage,
  markupTool,
  markupMenuOpen,
  onToggleMarkupMenu,
  onChooseMarkupTool,
  markupMenuRef,
  fitMode,
  effectiveZoom,
  onZoomDelta,
  onToggleFitMode,
  saving,
  onConfirmReplace,
  onSaveAsCopy,
  onBackToTools,
}: EditToolbarProps) {
  const activeMarkupMeta =
    ALL_MARKUP_TOOLS.find((t) => t.id === markupTool) ?? ALL_MARKUP_TOOLS[0];
  const ActiveMarkupIcon =
    mode === 'markup' ? activeMarkupMeta.icon : Highlighter;

  return (
    <div className="px-3.5 py-2 bg-white dark:bg-zinc-900 border-b border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2 shrink-0">
      {/* Left: Back, Sidebar toggle, Filename, Page stepper, Undo/Redo */}
      <div className="flex items-center gap-1.5 min-w-0">
        <button
          type="button"
          onClick={onBackToTools}
          className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800"
          title="Back to Tools"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Tools</span>
        </button>

        <button
          type="button"
          onClick={onToggleSidebar}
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
              onClick={onPrevPage}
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
              onClick={onNextPage}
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
          disabled={!canUndo}
          onClick={onUndo}
          aria-label="Undo"
          title="Undo (Ctrl+Z)"
          className="p-1.5 rounded-lg text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35"
        >
          <Undo2 className="w-4 h-4" />
        </button>
        <button
          type="button"
          disabled={!canRedo}
          onClick={onRedo}
          aria-label="Redo"
          title="Redo (Ctrl+Y)"
          className="p-1.5 rounded-lg text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35"
        >
          <Redo2 className="w-4 h-4" />
        </button>
      </div>

      {/* Center: Mode Switcher */}
      {docInfo && !docInfo.needsPassword && !docInfo.errorMessage && (
        <div className="flex items-center gap-1 bg-slate-100 dark:bg-zinc-800/90 p-1 rounded-xl text-xs">
          <button
            type="button"
            onClick={() => onSelectMode('select')}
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
              {formFieldCount > 0 ? ` / Forms (${formFieldCount})` : ''}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectMode('addText')}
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
            onClick={() => onSelectMode('coverText')}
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
            onClick={onOpenSignatureModal}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium text-slate-600 dark:text-zinc-300 hover:bg-white/60 dark:hover:bg-zinc-900/60"
            title="Add signature"
          >
            <PenTool className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" />
            <span>Sign</span>
          </button>

          <button
            type="button"
            onClick={onInsertLocalImage}
            aria-label="Insert local image"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-medium text-slate-600 dark:text-zinc-300 hover:bg-white/60 dark:hover:bg-zinc-900/60"
            title="Insert local image or stamp"
          >
            <ImagePlus className="w-3.5 h-3.5" />
            <span className="hidden lg:inline">Image</span>
          </button>

          <div ref={markupMenuRef} className="relative">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={markupMenuOpen}
              onClick={onToggleMarkupMenu}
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
                          onClick={() => onChooseMarkupTool(item.id)}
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
            onClick={() => onZoomDelta(-0.15)}
            aria-label="Zoom out"
            className="p-1 rounded hover:bg-white dark:hover:bg-zinc-700"
            title="Zoom out"
          >
            <Minus className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onToggleFitMode}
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
            onClick={() => onZoomDelta(0.15)}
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
            disabled={
              saving ||
              !docInfo ||
              docInfo.needsPassword ||
              Boolean(docInfo.errorMessage)
            }
            onClick={onConfirmReplace}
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
          disabled={
            saving ||
            !docInfo ||
            docInfo.needsPassword ||
            Boolean(docInfo.errorMessage)
          }
          onClick={onSaveAsCopy}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white disabled:opacity-40 transition-colors"
        >
          <Save className="w-3.5 h-3.5" />
          <span>{saving ? 'Saving...' : 'Save as Copy'}</span>
        </button>
      </div>
    </div>
  );
}
