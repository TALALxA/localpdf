export type ThemePreference = 'system' | 'light' | 'dark';

export type ToolId =
  | 'merge'
  | 'split'
  | 'compress'
  | 'organize'
  | 'edit'
  | 'images'
  | 'protect'
  | 'metadata';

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

// --- Safe Save + Merge, Organize & Split ---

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

// --- PDF Compression ---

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

// --- Edit PDF, Signatures, Annotations, Forms & Recovery ---

export interface SavedSignatureItem {
  id: string;
  label: string;
  createdAtUnix: number;
  pngDataUrl: string;
}

export interface PdfFormFieldInfo {
  widgetId: string;
  pageIndex: number;
  annotationIndex: number;
  fieldName: string;
  fieldKind:
    | 'text'
    | 'multilineText'
    | 'checkbox'
    | 'radio'
    | 'combo'
    | 'list'
    | string;
  rect: NormalizedRect;
  textValue: string;
  checked: boolean;
  options: string[];
  readOnly: boolean;
}

export interface AddedTextBoxOp {
  pageIndex: number;
  left: number;
  top: number;
  width: number;
  height: number;
  text: string;
  fontFamily: string;
  fontSizePts: number;
  colorHex: string;
  bold: boolean;
  italic: boolean;
  align?: 'left' | 'center' | 'right' | null;
  coverBackgroundHex?: string | null;
}

export interface AddedImageOp {
  pageIndex: number;
  left: number;
  top: number;
  width: number;
  height: number;
  imageSource: string;
  rotationDegrees: number;
  isSignature?: boolean;
}

export interface EditableOverlayState {
  addedTexts: AddedTextBoxOp[];
  addedImages: AddedImageOp[];
  annotations: EditorAnnotationOp[];
}

export type EditorAnnotationOp =
  | {
      kind: 'textMarkup';
      pageIndex: number;
      markupType: 'highlight' | 'underline' | 'strikeout';
      left: number;
      top: number;
      width: number;
      height: number;
      colorHex: string;
    }
  | {
      kind: 'freehandInk';
      pageIndex: number;
      points: [number, number][];
      colorHex: string;
      strokeWidthPts: number;
    }
  | {
      kind: 'shape';
      pageIndex: number;
      shapeType: 'rectangle' | 'ellipse' | 'line' | 'arrow';
      startX: number;
      startY: number;
      endX: number;
      endY: number;
      strokeColorHex: string;
      fillColorHex?: string | null;
      strokeWidthPts: number;
    };

export interface FormFieldUpdateOp {
  pageIndex: number;
  annotationIndex: number;
  fieldName: string;
  fieldKind: string;
  textValue?: string | null;
  checked?: boolean | null;
}

export interface PdfEditCommitRequest {
  sourcePath: string;
  password?: string | null;
  addedTexts: AddedTextBoxOp[];
  addedImages: AddedImageOp[];
  annotations: EditorAnnotationOp[];
  formUpdates: FormFieldUpdateOp[];
  flattenForms: boolean;
}

export interface RecoveryDraftEnvelope {
  sourcePath: string;
  fileFingerprint: string;
  savedAtUnix: number;
  draftJson: string;
}

// --- Viewer Text Selection, Multi-PDF Tabs & Native Windows Print ---

export interface PdfPageTextSpan {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
  dir: 'ltr' | 'rtl';
}

export interface PrintDocumentOutcome {
  printedPages: number;
  cancelled: boolean;
}

export interface PrintProgressPayload {
  currentPage: number;
  totalPages: number;
}

export interface ViewerTabViewState {
  currentPage: number;
  scrollTop: number;
  zoomScale: number;
  fitMode: 'width' | 'page' | 'custom';
  twoPageSpread: boolean;
  viewRotation: 0 | 90 | 180 | 270;
  darkReadingMode: boolean;
  drawerOpen: boolean;
  drawerTab: 'thumbs' | 'outline';
  findOpen: boolean;
  findQuery: string;
  findMatchCase: boolean;
  findWholeWord: boolean;
}

export interface ViewerTabFormDraft {
  fields: PdfFormFieldInfo[];
  values: Record<string, { textValue: string; checked: boolean }>;
  initialValues: Record<string, { textValue: string; checked: boolean }>;
  dirty: boolean;
}

export interface ViewerTabSession {
  id: string;
  path: string;
  doc: PdfDocumentInfo | null;
  loading: boolean;
  passwordMemory?: string;
  initialPage: number;
  initialSearch: string;
  jumpNonce: number;
  reloadNonce: number;
  viewState: ViewerTabViewState;
  formDraft: ViewerTabFormDraft | null;
}

// --- Images <-> PDF ---

interface ImageToPdfItem {
  path: string;
  rotationDegrees: number;
}

export interface ImagesToPdfRequest {
  items: ImageToPdfItem[];
  pageSize: 'fit' | 'a4' | 'letter';
  orientation: 'auto' | 'portrait' | 'landscape';
  marginPts: number;
  destinationPath: string;
}

export interface ExportPdfImagesRequest {
  sourcePath: string;
  password?: string | null;
  pageRange?: string | null;
  format: 'png' | 'jpg' | 'webp';
  dpi: number;
  outputDir: string;
  useSubfolder: boolean;
}

export interface ExportPdfImagesResult {
  outputDir: string;
  exportedPaths: string[];
  pageCount: number;
}

export interface ExportImagesProgressPayload {
  currentPage: number;
  totalPages: number;
}

// --- Password Protect (AES-256) & Unlock PDF ---

export interface ProtectPdfRequest {
  sourcePath: string;
  existingPassword?: string | null;
  userPassword: string;
  replaceOriginal: boolean;
  destinationPath?: string | null;
}

export interface UnlockPdfRequest {
  sourcePath: string;
  password: string;
  replaceOriginal: boolean;
  destinationPath?: string | null;
}

// --- Metadata Editor & Privacy Sanitizer ---

export interface PdfMetadataInfo {
  path: string;
  pageCount: number;
  isEncrypted: boolean;
  title: string;
  author: string;
  subject: string;
  keywords: string;
  creator: string;
  producer: string;
  creationDate: string;
  modDate: string;
  hasXmpMetadata: boolean;
  hasHiddenMetadata: boolean;
}

export interface UpdatePdfMetadataRequest {
  sourcePath: string;
  password?: string | null;
  title: string;
  author: string;
  subject: string;
  keywords: string;
  creator: string;
  producer: string;
  sanitizeAll: boolean;
  stripXmpAndHidden: boolean;
  replaceOriginal: boolean;
  destinationPath?: string | null;
}
