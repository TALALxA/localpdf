import { ArrowLeft, FilePlus2, FileText } from 'lucide-react';
import { pickPdfFiles } from '../../lib/ipc';
import type { ToolId } from '../../lib/types';
import { useAppStore } from '../../stores/appStore';

const TOOL_TITLES: Record<ToolId, { title: string; milestone: string }> = {
  merge: {
    title: 'Merge PDF',
    milestone: 'Milestone 3 — Visual file & page-thumbnail mixer',
  },
  split: {
    title: 'Split PDF',
    milestone: 'Milestone 3 — Custom ranges, intervals & burst mode',
  },
  compress: {
    title: 'Compress PDF',
    milestone: 'Milestone 4 — 3 quality presets + < 2 MB Portal Target mode',
  },
  organize: {
    title: 'Organize Pages',
    milestone: 'Milestone 3 — Reorder, rotate, delete & insert pages',
  },
  edit: {
    title: 'Edit PDF',
    milestone:
      'Milestone 5 — In-place text edit, e-signatures, markup & AcroForms',
  },
};

export function ToolShell() {
  const activeTool = useAppStore((s) => s.activeTool);
  const queuedToolPaths = useAppStore((s) => s.queuedToolPaths);
  const navigate = useAppStore((s) => s.navigate);
  const openTool = useAppStore((s) => s.openTool);

  if (!activeTool) return null;
  const info = TOOL_TITLES[activeTool];
  const allowMultiple = activeTool === 'merge' || activeTool === 'compress';

  const handleAddFiles = async () => {
    const picked = await pickPdfFiles(allowMultiple);
    if (picked.length === 0) return;
    const next = allowMultiple
      ? Array.from(new Set([...queuedToolPaths, ...picked]))
      : [picked[0]];
    openTool(activeTool, next);
  };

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

      <div className="p-6 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xs">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-bold text-slate-900 dark:text-zinc-100">
              {info.title}
            </h1>
            <p className="mt-1 text-xs text-slate-500 dark:text-zinc-400">
              {info.milestone}
            </p>
          </div>
          <button
            type="button"
            onClick={handleAddFiles}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-medium bg-rose-600 hover:bg-rose-700 text-white transition-colors"
          >
            <FilePlus2 className="w-4 h-4" />
            <span>{allowMultiple ? 'Select PDFs' : 'Select PDF'}</span>
          </button>
        </div>

        {queuedToolPaths.length === 0 ? (
          <div className="mt-6 p-8 rounded-xl border border-dashed border-slate-300 dark:border-zinc-800 text-center text-xs text-slate-500 dark:text-zinc-400">
            Drop {allowMultiple ? 'one or more PDFs' : 'a PDF'} here or click
            Select above.
          </div>
        ) : (
          <ul className="mt-6 divide-y divide-slate-200 dark:divide-zinc-800 border border-slate-200 dark:border-zinc-800 rounded-lg overflow-hidden">
            {queuedToolPaths.map((p) => (
              <li
                key={p}
                className="px-4 py-2.5 flex items-center gap-3 text-xs bg-slate-50/70 dark:bg-zinc-950/60"
              >
                <FileText className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
                <span className="truncate text-slate-800 dark:text-zinc-200">
                  {p}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
