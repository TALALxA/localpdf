import { useState } from 'react';
import {
  ArrowLeft,
  FileDown,
  FilePenLine,
  FileText,
  KeyRound,
  LayoutPanelTop,
  Lock,
  Scissors,
} from 'lucide-react';
import { useAppStore } from '../../stores/appStore';

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1
  );
  const val = bytes / Math.pow(1024, idx);
  return `${val.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
}

export function ViewerShell() {
  const activePdf = useAppStore((s) => s.activePdf);
  const navigate = useAppStore((s) => s.navigate);
  const openTool = useAppStore((s) => s.openTool);
  const openPdfInViewer = useAppStore((s) => s.openPdfInViewer);

  const [password, setPassword] = useState('');

  if (!activePdf) {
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
          Back to Tool Hub
        </button>
      </div>
    );
  }

  const handlePasswordUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) return;
    const pwd = password;
    setPassword('');
    await openPdfInViewer(activePdf.path, pwd);
  };

  return (
    <div className="h-full flex flex-col">
      {/* Top viewer bar + Quick Handoff Strip */}
      <div className="h-12 px-4 flex items-center justify-between gap-4 border-b border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={() => navigate('hub')}
            className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-slate-100 dark:hover:bg-zinc-800"
            title="Back to Tool Hub"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold truncate text-slate-900 dark:text-zinc-100">
              {activePdf.fileName}
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
              {formatBytes(activePdf.fileSizeBytes)}
              {activePdf.pageCount !== null
                ? ` • ${activePdf.pageCount} page${activePdf.pageCount === 1 ? '' : 's'}`
                : ''}
              {activePdf.isEncrypted ? ' • Encrypted' : ''}
            </p>
          </div>
        </div>

        {/* 1-Click Tool Handoff Strip */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => openTool('edit', [activePdf.path])}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-violet-500/15 hover:text-violet-700 dark:hover:text-violet-300 text-slate-700 dark:text-zinc-200 transition-colors"
          >
            <FilePenLine className="w-3.5 h-3.5" />
            <span>Edit</span>
          </button>
          <button
            type="button"
            onClick={() => openTool('organize', [activePdf.path])}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-sky-500/15 hover:text-sky-700 dark:hover:text-sky-300 text-slate-700 dark:text-zinc-200 transition-colors"
          >
            <LayoutPanelTop className="w-3.5 h-3.5" />
            <span>Organize</span>
          </button>
          <button
            type="button"
            onClick={() => openTool('split', [activePdf.path])}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-orange-500/15 hover:text-orange-700 dark:hover:text-orange-300 text-slate-700 dark:text-zinc-200 transition-colors"
          >
            <Scissors className="w-3.5 h-3.5" />
            <span>Split</span>
          </button>
          <button
            type="button"
            onClick={() => openTool('compress', [activePdf.path])}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-emerald-500/15 hover:text-emerald-700 dark:hover:text-emerald-300 text-slate-700 dark:text-zinc-200 transition-colors"
          >
            <FileDown className="w-3.5 h-3.5" />
            <span>Compress</span>
          </button>
        </div>
      </div>

      {/* Viewer body (PDFium live metadata + password prompt; full page canvas arrives in Milestone 2) */}
      <div className="flex-1 overflow-y-auto p-8 flex items-center justify-center bg-slate-100/70 dark:bg-zinc-950">
        {activePdf.isEncrypted && activePdf.pageCount === null ? (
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
              Enter the password to unlock in memory. Passwords are never saved
              to disk.
            </p>
            {activePdf.errorMessage && (
              <p className="mt-2 text-xs text-rose-600 dark:text-rose-400">
                {activePdf.errorMessage}
              </p>
            )}
            <div className="mt-4 relative">
              <KeyRound className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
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
        ) : (
          <div className="w-full max-w-lg p-6 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xs">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-rose-500/10 text-rose-600 dark:text-rose-400 flex items-center justify-center">
                <FileText className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-slate-900 dark:text-zinc-100 truncate">
                  {activePdf.title || activePdf.fileName}
                </h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400 truncate">
                  {activePdf.path}
                </p>
              </div>
            </div>

            {activePdf.errorMessage ? (
              <p className="mt-4 text-xs text-rose-600 dark:text-rose-400">
                {activePdf.errorMessage}
              </p>
            ) : (
              <dl className="mt-5 grid grid-cols-2 gap-3 text-xs">
                <div className="p-3 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200/70 dark:border-zinc-800">
                  <dt className="text-slate-500 dark:text-zinc-400">Pages</dt>
                  <dd className="mt-0.5 text-sm font-semibold text-slate-900 dark:text-zinc-100">
                    {activePdf.pageCount ?? '—'}
                  </dd>
                </div>
                <div className="p-3 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200/70 dark:border-zinc-800">
                  <dt className="text-slate-500 dark:text-zinc-400">
                    File Size
                  </dt>
                  <dd className="mt-0.5 text-sm font-semibold text-slate-900 dark:text-zinc-100">
                    {formatBytes(activePdf.fileSizeBytes)}
                  </dd>
                </div>
                {activePdf.author && (
                  <div className="col-span-2 p-3 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200/70 dark:border-zinc-800">
                    <dt className="text-slate-500 dark:text-zinc-400">
                      Author
                    </dt>
                    <dd className="mt-0.5 font-medium text-slate-900 dark:text-zinc-100 truncate">
                      {activePdf.author}
                    </dd>
                  </div>
                )}
              </dl>
            )}

            <p className="mt-4 text-xs text-slate-500 dark:text-zinc-400">
              PDFium inspected this document locally. High-DPI continuous canvas
              rendering, bookmarks, and Ctrl+F search activate in Milestone 2.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
