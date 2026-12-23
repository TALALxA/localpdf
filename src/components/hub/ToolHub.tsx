import {
  Combine,
  FileDown,
  FilePenLine,
  LayoutPanelTop,
  Scissors,
} from 'lucide-react';
import type { ToolId } from '../../lib/types';
import { useAppStore } from '../../stores/appStore';

interface ToolCardSpec {
  id: ToolId;
  title: string;
  description: string;
  accent: string;
  hoverBorder: string;
  hoverTitle: string;
  icon: typeof Combine;
}

const TOOL_CARDS: ToolCardSpec[] = [
  {
    id: 'merge',
    title: 'Merge PDF',
    description:
      'Combine multiple PDFs into one file and arrange pages in any order.',
    accent:
      'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20',
    hoverBorder: 'hover:border-rose-500/60 dark:hover:border-rose-500/60',
    hoverTitle: 'group-hover:text-rose-600 dark:group-hover:text-rose-400',
    icon: Combine,
  },
  {
    id: 'split',
    title: 'Split PDF',
    description:
      'Extract specific pages or split a document into separate files.',
    accent:
      'bg-orange-500/10 text-orange-600 dark:text-orange-400 border-orange-500/20',
    hoverBorder: 'hover:border-orange-500/60 dark:hover:border-orange-500/60',
    hoverTitle: 'group-hover:text-orange-600 dark:group-hover:text-orange-400',
    icon: Scissors,
  },
  {
    id: 'compress',
    title: 'Compress PDF',
    description:
      'Reduce file size while keeping text clear, or fit under a size limit.',
    accent:
      'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20',
    hoverBorder: 'hover:border-emerald-500/60 dark:hover:border-emerald-500/60',
    hoverTitle: 'group-hover:text-emerald-600 dark:group-hover:text-emerald-400',
    icon: FileDown,
  },
  {
    id: 'organize',
    title: 'Organize Pages',
    description:
      'Reorder, rotate, delete, or insert pages visually.',
    accent:
      'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20',
    hoverBorder: 'hover:border-sky-500/60 dark:hover:border-sky-500/60',
    hoverTitle: 'group-hover:text-sky-600 dark:group-hover:text-sky-400',
    icon: LayoutPanelTop,
  },
  {
    id: 'edit',
    title: 'Edit PDF',
    description:
      'Add or replace text, sign, insert images, highlight, draw, and fill forms.',
    accent:
      'bg-violet-500/10 text-violet-600 dark:text-violet-400 border-violet-500/20',
    hoverBorder: 'hover:border-violet-500/60 dark:hover:border-violet-500/60',
    hoverTitle: 'group-hover:text-violet-600 dark:group-hover:text-violet-400',
    icon: FilePenLine,
  },
];

export function ToolHub() {
  const openTool = useAppStore((s) => s.openTool);

  return (
    <div className="max-w-5xl mx-auto px-6 py-8">
      <div className="mb-7">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-zinc-100">
          Tools
        </h1>
      </div>

      {/* Tool Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {TOOL_CARDS.map((card) => {
          const Icon = card.icon;
          return (
            <button
              key={card.id}
              type="button"
              onClick={() => openTool(card.id)}
              className={`group text-left p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-zinc-800 ${card.hoverBorder} shadow-2xs hover:shadow-md transition-all`}
            >
              <div
                className={`w-11 h-11 rounded-xl border flex items-center justify-center ${card.accent}`}
              >
                <Icon className="w-5 h-5" />
              </div>

              <h2
                className={`mt-4 text-base font-semibold text-slate-900 dark:text-zinc-100 ${card.hoverTitle} transition-colors`}
              >
                {card.title}
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-zinc-400">
                {card.description}
              </p>
            </button>
          );
        })}
      </div>
    </div>
  );
}
