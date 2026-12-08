export type ThemePreference = 'system' | 'light' | 'dark';

export type ToolId = 'merge' | 'split' | 'compress' | 'organize' | 'edit';

export type NavView =
  | 'hub'
  | 'recents'
  | 'favorites'
  | 'folder'
  | 'search'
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

export interface IndexedPdfRecord {
  id: number;
  path: string;
  parentDir: string;
  fileName: string;
  fileSize: number;
  mtimeSecs: number;
  pageCount: number | null;
  title: string | null;
  author: string | null;
  isEncrypted: boolean;
  hasTextLayer: boolean;
  isValid: boolean;
  isFavorite: boolean;
  lastOpenedAt: number | null;
}

export interface SubfolderEntry {
  name: string;
  path: string;
  mtimeSecs: number;
}

export interface FolderContents {
  folderPath: string;
  parentPath: string | null;
  subfolders: SubfolderEntry[];
  files: IndexedPdfRecord[];
}

export interface LibrarySearchHit {
  file: IndexedPdfRecord;
  matchedPage: number | null;
  snippet: string;
}

export interface PdfPageDimension {
  pageIndex: number;
  widthPts: number;
  heightPts: number;
  rotationDegrees: number;
}

export interface PdfBookmarkNode {
  title: string;
  pageIndex: number | null;
  children: PdfBookmarkNode[];
}

export interface PdfDocumentInfo {
  path: string;
  fileName: string;
  fileSizeBytes: number;
  isEncrypted: boolean;
  needsPassword: boolean;
  title: string | null;
  author: string | null;
  pages: PdfPageDimension[];
  bookmarks: PdfBookmarkNode[];
  errorMessage: string | null;
}

export interface NormalizedRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface InDocSearchMatch {
  pageIndex: number;
  rects: NormalizedRect[];
}

// --- Milestone 3: Safe Save + Merge, Organize & Split ---

export interface SourcePdfInput {
  sourceId: string;
  path: string;
  password?: string | null;
}

export type PageRecipeItem =
  | {
      kind: 'source';
      sourceId: string;
      pageIndex: number;
      extraRotationDegrees: number;
    }
  | {
      kind: 'blank';
      widthPts: number;
      heightPts: number;
      extraRotationDegrees: number;
    };

export interface SafeSaveOutcome {
  savedPath: string;
  pageCount: number;
  fileSizeBytes: number;
  replacedOriginalToRecycleBin: boolean;
}

export interface SafeSaveError {
  code: 'TARGET_LOCKED' | 'VERIFY_FAILED' | 'IO_ERROR' | string;
  message: string;
}

export type SplitModeSpec =
  | {
      mode: 'customRanges';
      rangeExpr: string;
      mergeIntoSinglePdf: boolean;
    }
  | {
      mode: 'fixedInterval';
      everyNPages: number;
    }
  | {
      mode: 'burstPages';
      selectedPages: number[];
    };

export interface SplitExecutionResult {
  outputDir: string;
  files: SafeSaveOutcome[];
}

// --- Milestone 4: Compress PDF ---

export type CompressionMode =
  | { kind: 'highQuality' }
  | { kind: 'balanced' }
  | { kind: 'maximum' }
  | { kind: 'targetMaxMb'; maxMb: number };

export interface CompressInputItem {
  path: string;
  password?: string | null;
}

export interface CompressionAnalysisItem {
  previewId: string;
  sourcePath: string;
  fileName: string;
  pageCount: number;
  originalBytes: number;
  compressedBytes: number;
  savedBytes: number;
  savedPercent: number;
  alreadyOptimal: boolean;
  targetCeilingBytes: number | null;
  reachedTarget: boolean;
  isEncrypted: boolean;
}
