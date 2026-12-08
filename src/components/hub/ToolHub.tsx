import {
  Combine,
  FileDown,
  FilePenLine,
  FileUp,
  LayoutPanelTop,
  Scissors,
} from 'lucide-react';
import { pickPdfFiles } from '../../lib/ipc';
import type { ToolId } from '../../lib/types';
import { useAppStore } from '../../stores/appStore';

interface ToolCardSpec {
  id: ToolId;
  title: string;
  description: string;
  badge?: string;
  accent: string;
  icon: typeof Combine;
}

const TOOL_CARDS: ToolCardSpec[] = [
  {
    id: 'merge',
    title: 'Merge PDF',
    description:
      'Combine multiple PDFs in file order or mix individual pages visually.',
    accent:
      'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20',
    icon: Combine,
  },
  {
    id: 'split',
    title: 'Split PDF',
    description:
      'Extract custom page ranges, split at fixed intervals, or burst into single pages.',
    accent:
      'bg-orange-500/10 text-orange-600 dark:text-orange-400 border-orange-500/20',
    icon: Scissors,
  },
  {
    id: 'compress',
    title: 'Compress PDF',
    description:
      'Reduce file size with quality presets or target < 2 MB for upload portals.',
    badge: '< 2 MB Mode',
    accent:
      'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20',
    icon: FileDown,
  },
  {
    id: 'organize',
    title: 'Organize Pages',
    description:
      'Reorder, rotate, delete, or insert pages in a clean thumbnail grid.',
    accent:
      'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20',
    icon: LayoutPanelTop,
  },
  {
    id: 'edit',
    title: 'Edit PDF',
    description:
      'Edit existing text in place, add text, images, e-signatures, markup, and fill forms.',
    accent:
      'bg-violet-500/10 text-violet-600 dark:text-violet-400 border-violet-500/20',
    icon: FilePenLine,
  },
];

export function ToolHub() {
  const openTool = useAppStore((s) => s.openTool);
  const openPdfInViewer = useAppStore((s) => s.openPdfInViewer);

  const handleQuickView = async () => {
    const picked = await pickPdfFiles(false);
    if (picked[0]) {
      await openPdfInViewer(picked[0]);
    }
  };

  return (
    <div className="max-w-5xl mx-auto px-6 py-8">
      <div className="mb-7">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-zinc-100">
          PDF Tools
        </h1>
        <p className="mt-1 text-sm text-slate-500 dark:text-zinc-400">
          100% local and offline. Originals are untouched by default.
        </p>
      </div>

      {/* 5 Core iLovePDF-style Tool Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {TOOL_CARDS.map((card) => {
          const Icon = card.icon;
          return (
            <button
              key={card.id}
              type="button"
              onClick={() => openTool(card.id)}
              className="group text-left p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-zinc-800 hover:border-rose-500/60 dark:hover:border-rose-500/60 shadow-2xs hover:shadow-md transition-all"
            >
              <div className="flex items-start justify-between gap-2">
                <div
                  className={`w-11 h-11 rounded-xl border flex items-center justify-center ${card.accent}`}
                >
                  <Icon className="w-5 h-5" />
                </div>
                {card.badge && (
                  <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20">
                    {card.badge}
                  </span>
                )}
              </div>

              <h2 className="mt-4 text-base font-semibold text-slate-900 dark:text-zinc-100 group-hover:text-rose-600 dark:group-hover:text-rose-400 transition-colors">
                {card.title}
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-zinc-400">
                {card.description}
              </p>
            </button>
          );
        })}
      </div>

      {/* Quick dropzone / Viewer launch bar */}
      <div className="mt-8 p-5 rounded-xl border border-dashed border-slate-300 dark:border-zinc-800 bg-slate-100/60 dark:bg-zinc-900/40 flex flex-col sm:flex-row items-center justify-between gap-4">
        <div>
          <p className="text-sm font-medium text-slate-800 dark:text-zinc-200">
            Drop any PDF anywhere on this window to view it instantly
          </p>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            Dropping multiple PDFs opens them directly in Merge PDF.
          </p>
        </div>
        <button
          type="button"
          onClick={handleQuickView}
          className="shrink-0 inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 hover:border-slate-300 dark:hover:border-zinc-600 text-slate-800 dark:text-zinc-100 shadow-2xs transition-colors"
        >
          <FileUp className="w-4 h-4 text-rose-600 dark:text-rose-400" />
          <span>Browse Local PDF...</span>
        </button>
      </div>
    </div>
  );
}
