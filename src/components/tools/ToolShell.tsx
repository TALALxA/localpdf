import { lazy, Suspense } from 'react';
import { useAppStore } from '../../stores/appStore';

const MergeTool = lazy(() =>
  import('./MergeTool').then((m) => ({ default: m.MergeTool }))
);
const OrganizeTool = lazy(() =>
  import('./OrganizeTool').then((m) => ({ default: m.OrganizeTool }))
);
const SplitTool = lazy(() =>
  import('./SplitTool').then((m) => ({ default: m.SplitTool }))
);
const CompressTool = lazy(() =>
  import('./CompressTool').then((m) => ({ default: m.CompressTool }))
);
const EditTool = lazy(() =>
  import('./EditTool').then((m) => ({ default: m.EditTool }))
);

function ToolFallback() {
  return (
    <div className="h-full flex items-center justify-center p-12 text-xs text-slate-400">
      Loading tool...
    </div>
  );
}

export function ToolShell() {
  const activeTool = useAppStore((s) => s.activeTool);

  if (!activeTool) return null;

  return (
    <Suspense fallback={<ToolFallback />}>
      {activeTool === 'merge' && <MergeTool />}
      {activeTool === 'organize' && <OrganizeTool />}
      {activeTool === 'split' && <SplitTool />}
      {activeTool === 'compress' && <CompressTool />}
      {activeTool === 'edit' && <EditTool />}
    </Suspense>
  );
}
