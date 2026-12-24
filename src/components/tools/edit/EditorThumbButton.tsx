import { LazyPdfThumbnail } from '../../common/LazyPdfThumbnail';

export function EditorThumbButton({
  docPath,
  password,
  pageIndex,
  reloadKey,
  active,
  editBadgeCount,
  onClick,
}: {
  docPath: string;
  password?: string;
  pageIndex: number;
  reloadKey?: number;
  active: boolean;
  editBadgeCount: number;
  onClick: () => void;
}) {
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
      <LazyPdfThumbnail
        docPath={docPath}
        password={password}
        pageIndex={pageIndex}
        reloadKey={reloadKey}
        targetWidthPx={160}
        eager={pageIndex < 8}
        alt={`Page ${pageIndex + 1}`}
        className="w-24 aspect-[1/1.38] bg-white rounded-md border border-slate-200 dark:border-zinc-700 overflow-hidden flex items-center justify-center shadow-2xs"
        imgClassName="max-w-full max-h-full object-contain"
        placeholder={
          <span className="text-[10px] text-slate-400">p.{pageIndex + 1}</span>
        }
      />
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
          <span className="px-1.5 py-0.5 rounded-full text-[9px] font-semibold bg-rose-600 text-white">
            {editBadgeCount}
          </span>
        )}
      </div>
    </button>
  );
}
