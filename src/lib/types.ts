export type ThemePreference = 'system' | 'light' | 'dark';

export type ToolId = 'merge' | 'split' | 'compress' | 'organize' | 'edit';

export type NavView =
  | 'hub'
  | 'recents'
  | 'favorites'
  | 'folder'
  | 'viewer'
  | 'tool';

export interface AppSettings {
  theme: ThemePreference;
  linkedFolders: string[];
  defaultSaveDir: string | null;
}

export interface EngineHealth {
  pdfiumLoaded: boolean;
  pdfiumPath: string;
  appVersion: string;
  isPortable: boolean;
  dataDir: string;
}

export interface PdfQuickSummary {
  path: string;
  fileName: string;
  fileSizeBytes: number;
  pageCount: number | null;
  isEncrypted: boolean;
  title: string | null;
  author: string | null;
  errorMessage: string | null;
}
