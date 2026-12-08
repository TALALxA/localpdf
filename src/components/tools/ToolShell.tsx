import { useAppStore } from '../../stores/appStore';
import { CompressTool } from './CompressTool';
import { EditTool } from './EditTool';
import { MergeTool } from './MergeTool';
import { OrganizeTool } from './OrganizeTool';
import { SplitTool } from './SplitTool';

export function ToolShell() {
  const activeTool = useAppStore((s) => s.activeTool);

  if (!activeTool) return null;

  if (activeTool === 'merge') return <MergeTool />;
  if (activeTool === 'organize') return <OrganizeTool />;
  if (activeTool === 'split') return <SplitTool />;
  if (activeTool === 'compress') return <CompressTool />;
  if (activeTool === 'edit') return <EditTool />;

  return null;
}
