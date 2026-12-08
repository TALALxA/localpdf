import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open } from '@tauri-apps/plugin-dialog';
import type {
  AppSettings,
  EngineHealth,
  PdfQuickSummary,
  ThemePreference,
} from './types';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const DEFAULT_BROWSER_SETTINGS: AppSettings = {
  theme: 'system',
  linkedFolders: [],
  defaultSaveDir: null,
};

export async function getAppSettings(): Promise<AppSettings> {
  if (!isTauriRuntime()) {
    return DEFAULT_BROWSER_SETTINGS;
  }
  return invoke<AppSettings>('get_app_settings');
}

export async function setThemePreference(
  theme: ThemePreference
): Promise<AppSettings> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_BROWSER_SETTINGS, theme };
  }
  return invoke<AppSettings>('set_theme_preference', { theme });
}

export async function addLinkedFolder(
  folderPath: string
): Promise<AppSettings> {
  if (!isTauriRuntime()) {
    return {
      ...DEFAULT_BROWSER_SETTINGS,
      linkedFolders: [folderPath],
    };
  }
  return invoke<AppSettings>('add_linked_folder', { folderPath });
}

export async function removeLinkedFolder(
  folderPath: string
): Promise<AppSettings> {
  if (!isTauriRuntime()) {
    return DEFAULT_BROWSER_SETTINGS;
  }
  return invoke<AppSettings>('remove_linked_folder', { folderPath });
}

export async function getEngineHealth(): Promise<EngineHealth> {
  if (!isTauriRuntime()) {
    return {
      pdfiumLoaded: false,
      pdfiumPath: 'Browser preview mode (run inside Tauri desktop shell)',
      appVersion: '0.1.0',
      isPortable: false,
      dataDir: '%LOCALAPPDATA%\\LocalPDF',
    };
  }
  return invoke<EngineHealth>('get_engine_health');
}

export async function consumeStartupOpenPdf(): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<string | null>('consume_startup_open_pdf');
}

export async function inspectPdfSummary(
  path: string,
  password?: string
): Promise<PdfQuickSummary> {
  if (!isTauriRuntime()) {
    return {
      path,
      fileName: path.split(/[\\/]/).pop() ?? path,
      fileSizeBytes: 0,
      pageCount: null,
      isEncrypted: false,
      title: null,
      author: null,
      errorMessage: 'Desktop engine unavailable in browser-only preview.',
    };
  }
  return invoke<PdfQuickSummary>('inspect_pdf_summary', {
    path,
    password: password ?? null,
  });
}

export async function pickPdfFiles(multiple = false): Promise<string[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  const selected = await open({
    multiple,
    directory: false,
    title: multiple ? 'Select PDF Files' : 'Open PDF File',
    filters: [{ name: 'PDF Documents', extensions: ['pdf'] }],
  });
  if (!selected) return [];
  return Array.isArray(selected) ? selected : [selected];
}

export async function pickFolderToLink(): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const selected = await open({
    multiple: false,
    directory: true,
    title: 'Link Local PDF Folder',
  });
  if (!selected || Array.isArray(selected)) return null;
  return selected;
}

export async function subscribeCliOpenPdf(
  onOpenPath: (pdfPath: string) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<string>('cli-open-pdf', (event) => {
    if (event.payload) {
      onOpenPath(event.payload);
    }
  });
}

export async function subscribeNativeFileDrop(handlers: {
  onHoverChange: (hovering: boolean) => void;
  onDropPdfPaths: (paths: string[]) => void;
}): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return getCurrentWebview().onDragDropEvent((event) => {
    const payload = event.payload;
    if (payload.type === 'enter' || payload.type === 'over') {
      handlers.onHoverChange(true);
    } else if (payload.type === 'leave') {
      handlers.onHoverChange(false);
    } else if (payload.type === 'drop') {
      handlers.onHoverChange(false);
      const pdfs = payload.paths.filter((p) =>
        p.toLowerCase().endsWith('.pdf')
      );
      if (pdfs.length > 0) {
        handlers.onDropPdfPaths(pdfs);
      }
    }
  });
}
