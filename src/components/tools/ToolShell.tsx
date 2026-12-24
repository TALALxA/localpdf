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
const ImagesPdfTool = lazy(() =>
  import('./ImagesPdfTool').then((m) => ({ default: m.ImagesPdfTool }))
);
const ProtectTool = lazy(() =>
  import('./ProtectTool').then((m) => ({ default: m.ProtectTool }))
);
const MetadataTool = lazy(() =>
  import('./MetadataTool').then((m) => ({ default: m.MetadataTool }))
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
      {activeTool === 'images' && <ImagesPdfTool />}
      {activeTool === 'protect' && <ProtectTool />}
      {activeTool === 'metadata' && <MetadataTool />}
    </Suspense>
  );
}
