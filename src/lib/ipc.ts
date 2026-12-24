import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open, save } from '@tauri-apps/plugin-dialog';
import type {
  AppSettings,
  CompressInputItem,
  CompressionAnalysisItem,
  CompressionMode,
  EditableOverlayState,
  ExportImagesProgressPayload,
  ExportPdfImagesRequest,
  ExportPdfImagesResult,
  FolderContents,
  ImagesToPdfRequest,
  InDocSearchMatch,
  IndexedPdfRecord,
  LibrarySearchHit,
  NormalizedRect,
  PageRecipeItem,
  PdfDocumentInfo,
  PdfEditCommitRequest,
  PdfFormFieldInfo,
  PdfMetadataInfo,
  PdfPageTextSpan,
  PrintDocumentOutcome,
  PrintProgressPayload,
  ProtectPdfRequest,
  RecoveryDraftEnvelope,
  SafeSaveError,
  SafeSaveOutcome,
  SavedSignatureItem,
  SourcePdfInput,
  SplitExecutionResult,
  SplitModeSpec,
  ThemePreference,
  UnlockPdfRequest,
  UpdatePdfMetadataRequest,
} from './types';

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const DEFAULT_BROWSER_SETTINGS: AppSettings = {
  theme: 'system',
  linkedFolders: [],
  defaultSaveDir: null,
};

export async function getAppSettings(): Promise<AppSettings> {
  if (!isTauriRuntime()) return DEFAULT_BROWSER_SETTINGS;
  return invoke<AppSettings>('get_app_settings');
}

export async function setThemePreference(
  theme: ThemePreference
): Promise<AppSettings> {
  if (!isTauriRuntime()) return { ...DEFAULT_BROWSER_SETTINGS, theme };
  return invoke<AppSettings>('set_theme_preference', { theme });
}

export async function addLinkedFolder(
  folderPath: string
): Promise<AppSettings> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_BROWSER_SETTINGS, linkedFolders: [folderPath] };
  }
  return invoke<AppSettings>('add_linked_folder', { folderPath });
}

export async function removeLinkedFolder(
  folderPath: string
): Promise<AppSettings> {
  if (!isTauriRuntime()) return DEFAULT_BROWSER_SETTINGS;
  return invoke<AppSettings>('remove_linked_folder', { folderPath });
}

export async function consumeStartupOpenPdf(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return invoke<string | null>('consume_startup_open_pdf');
}

// --- Folder Browser, Search & Filesystem Actions ---

export async function browseFolder(
  folderPath: string
): Promise<FolderContents> {
  if (!isTauriRuntime()) {
    return {
      folderPath,
      parentPath: null,
      subfolders: [],
      files: [],
    };
  }
  return invoke<FolderContents>('browse_folder', { folderPath });
}

export async function listRecentPdfs(): Promise<IndexedPdfRecord[]> {
  if (!isTauriRuntime()) return [];
  return invoke<IndexedPdfRecord[]>('list_recent_pdfs');
}

export async function removeFromRecents(paths: string[]): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('remove_from_recents_cmd', { paths });
}

export async function clearRecents(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('clear_recents_cmd');
}

export async function listFavoritePdfs(): Promise<IndexedPdfRecord[]> {
  if (!isTauriRuntime()) return [];
  return invoke<IndexedPdfRecord[]>('list_favorite_pdfs');
}

export async function toggleFavoritePdf(path: string): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invoke<boolean>('toggle_favorite_pdf', { path });
}

export async function searchLibrary(
  query: string
): Promise<LibrarySearchHit[]> {
  if (!isTauriRuntime()) return [];
  return invoke<LibrarySearchHit[]>('search_library', { query });
}

export async function createSubfolder(
  parentDir: string,
  folderName: string
): Promise<string> {
  return invoke<string>('create_subfolder_cmd', { parentDir, folderName });
}

export async function renameEntry(
  path: string,
  newName: string
): Promise<string> {
  return invoke<string>('rename_entry_cmd', { path, newName });
}

export async function movePdfsToFolder(
  pdfPaths: string[],
  targetDir: string
): Promise<string[]> {
  return invoke<string[]>('move_pdfs_cmd', { pdfPaths, targetDir });
}

export async function deleteToRecycleBin(paths: string[]): Promise<void> {
  await invoke('delete_to_recycle_bin_cmd', { paths });
}

export async function revealInExplorer(path: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('reveal_in_explorer_cmd', { path });
}

// --- Document Viewer, Page Renderer & In-Document Search ---

export async function getPdfDocumentInfo(
  path: string,
  password?: string,
  recordRecent = true
): Promise<PdfDocumentInfo> {
  if (!isTauriRuntime()) {
    return {
      path,
      fileName: path.split(/[\\/]/).pop() ?? path,
      fileSizeBytes: 0,
      isEncrypted: false,
      needsPassword: false,
      title: null,
      author: null,
      pages: [],
      bookmarks: [],
      errorMessage: 'Desktop engine unavailable in browser-only preview.',
    };
  }
  return invoke<PdfDocumentInfo>('get_pdf_document_info', {
    path,
    password: password ?? null,
    recordRecent,
  });
}

function toBlobArrayBuffer(raw: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (raw instanceof ArrayBuffer) {
    return raw;
  }
  if (raw.buffer instanceof ArrayBuffer) {
    return raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
      ? raw.buffer
      : raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  }
  const copy = new ArrayBuffer(raw.byteLength);
  new Uint8Array(copy).set(raw);
  return copy;
}

export async function renderPdfPageBlobUrl(
  path: string,
  pageIndex: number,
  targetWidthPx: number,
  password?: string,
  stripOverlay = false
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error('PDF rendering requires the desktop runtime.');
  }
  const raw = await invoke<ArrayBuffer | Uint8Array>('render_pdf_page_png', {
    path,
    pageIndex,
    targetWidthPx: Math.round(targetWidthPx),
    password: password ?? null,
    stripOverlay: stripOverlay || null,
  });
  const blob = new Blob([toBlobArrayBuffer(raw)], { type: 'image/png' });
  return URL.createObjectURL(blob);
}

export async function searchInPdf(
  path: string,
  query: string,
  password?: string,
  opts?: { matchCase?: boolean; wholeWord?: boolean }
): Promise<InDocSearchMatch[]> {
  if (!isTauriRuntime()) return [];
  return invoke<InDocSearchMatch[]>('search_in_pdf', {
    path,
    query,
    password: password ?? null,
    matchCase: opts?.matchCase ?? false,
    wholeWord: opts?.wholeWord ?? false,
  });
}

export async function getPdfPageTextLayer(
  path: string,
  pageIndex: number,
  password?: string
): Promise<PdfPageTextSpan[]> {
  if (!isTauriRuntime()) return [];
  return invoke<PdfPageTextSpan[]>('get_pdf_page_text_layer_cmd', {
    path,
    pageIndex,
    password: password ?? null,
  });
}

export async function printPdfDocument(
  path: string,
  password?: string
): Promise<PrintDocumentOutcome> {
  if (!isTauriRuntime()) {
    return { printedPages: 0, cancelled: true };
  }
  return invoke<PrintDocumentOutcome>('print_pdf_cmd', {
    path,
    password: password ?? null,
  });
}

export async function subscribePrintProgress(
  onProgress: (payload: PrintProgressPayload) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<PrintProgressPayload>('print-progress', (event) => {
    if (event.payload) onProgress(event.payload);
  });
}

// --- Images <-> PDF, Password Protect/Unlock & Metadata ---

export async function pickImageFiles(
  multiple = true,
  title = 'Select Images'
): Promise<string[]> {
  if (!isTauriRuntime()) return [];
  const selected = await open({
    multiple,
    directory: false,
    title,
    filters: [
      {
        name: 'Images (JPG, PNG, WebP)',
        extensions: ['jpg', 'jpeg', 'png', 'webp'],
      },
    ],
  });
  if (!selected) return [];
  return Array.isArray(selected) ? selected : [selected];
}

export async function renderImageThumbnailBlobUrl(
  path: string,
  maxDim = 240
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error('Image preview requires the desktop runtime.');
  }
  const raw = await invoke<ArrayBuffer | Uint8Array>(
    'render_image_thumbnail_png_cmd',
    { path, maxDim }
  );
  const blob = new Blob([toBlobArrayBuffer(raw)], { type: 'image/png' });
  return URL.createObjectURL(blob);
}

export async function imagesToPdf(
  request: ImagesToPdfRequest
): Promise<SafeSaveOutcome> {
  return invoke<SafeSaveOutcome>('images_to_pdf_cmd', { request });
}

export async function exportPdfToImages(
  request: ExportPdfImagesRequest
): Promise<ExportPdfImagesResult> {
  return invoke<ExportPdfImagesResult>('export_pdf_to_images_cmd', { request });
}

export async function subscribeExportImagesProgress(
  onProgress: (payload: ExportImagesProgressPayload) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<ExportImagesProgressPayload>(
    'export-images-progress',
    (event) => {
      if (event.payload) onProgress(event.payload);
    }
  );
}

export async function protectPdf(
  request: ProtectPdfRequest
): Promise<SafeSaveOutcome> {
  return invoke<SafeSaveOutcome>('protect_pdf_cmd', { request });
}

export async function unlockPdf(
  request: UnlockPdfRequest
): Promise<SafeSaveOutcome> {
  return invoke<SafeSaveOutcome>('unlock_pdf_cmd', { request });
}

export async function inspectPdfMetadata(
  path: string,
  password?: string
): Promise<PdfMetadataInfo> {
  return invoke<PdfMetadataInfo>('inspect_pdf_metadata_cmd', {
    path,
    password: password ?? null,
  });
}

export async function updatePdfMetadata(
  request: UpdatePdfMetadataRequest
): Promise<SafeSaveOutcome> {
  return invoke<SafeSaveOutcome>('update_pdf_metadata_cmd', { request });
}

// --- Safe Save, Merge, Organize & Split ---

export async function suggestOutputCopyPath(
  sourcePath: string,
  suffix: string
): Promise<string> {
  if (!isTauriRuntime()) {
    return sourcePath.replace(/\.pdf$/i, '') + `${suffix}.pdf`;
  }
  return invoke<string>('suggest_output_copy_path', { sourcePath, suffix });
}

export async function pickSavePdfDestination(
  defaultPath: string,
  title = 'Save Output PDF Copy'
): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return save({
    title,
    defaultPath,
    filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
  });
}

export async function assemblePdf(params: {
  sources: SourcePdfInput[];
  items: PageRecipeItem[];
  destinationPath?: string;
  replaceOriginalPath?: string;
}): Promise<SafeSaveOutcome> {
  return invoke<SafeSaveOutcome>('assemble_pdf_cmd', {
    sources: params.sources,
    items: params.items,
    destinationPath: params.destinationPath ?? null,
    replaceOriginalPath: params.replaceOriginalPath ?? null,
  });
}

export async function splitPdf(params: {
  source: SourcePdfInput;
  splitSpec: SplitModeSpec;
  singleOutputFile?: string;
  outputDir?: string;
  createSubfolder: boolean;
}): Promise<SplitExecutionResult> {
  return invoke<SplitExecutionResult>('split_pdf_cmd', {
    source: params.source,
    splitSpec: params.splitSpec,
    singleOutputFile: params.singleOutputFile ?? null,
    outputDir: params.outputDir ?? null,
    createSubfolder: params.createSubfolder,
  });
}

// --- PDF Compression & Side-by-Side Preview ---

export async function analyzeCompressBatch(
  inputs: CompressInputItem[],
  mode: CompressionMode
): Promise<CompressionAnalysisItem[]> {
  return invoke<CompressionAnalysisItem[]>('analyze_compress_batch_cmd', {
    inputs,
    mode,
  });
}

export async function cancelCompressAnalysis(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('cancel_compress_analysis_cmd');
}

export async function renderCompressedPreviewBlobUrl(
  previewId: string,
  pageIndex: number,
  targetWidthPx: number
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error('Compressed preview requires the desktop runtime.');
  }
  const raw = await invoke<ArrayBuffer | Uint8Array>(
    'render_compressed_preview_page_png',
    {
      previewId,
      pageIndex,
      targetWidthPx: Math.round(targetWidthPx),
    }
  );
  const blob = new Blob([toBlobArrayBuffer(raw)], { type: 'image/png' });
  return URL.createObjectURL(blob);
}

export async function saveCompressedSingle(params: {
  previewId: string;
  source: CompressInputItem;
  mode: CompressionMode;
  destinationPath?: string;
  replaceOriginalPath?: string;
}): Promise<SafeSaveOutcome> {
  return invoke<SafeSaveOutcome>('save_compressed_single_cmd', {
    previewId: params.previewId,
    source: params.source,
    mode: params.mode,
    destinationPath: params.destinationPath ?? null,
    replaceOriginalPath: params.replaceOriginalPath ?? null,
  });
}

export async function saveCompressedBatch(params: {
  items: { previewId: string; source: CompressInputItem }[];
  mode: CompressionMode;
  outputDir: string;
}): Promise<SafeSaveOutcome[]> {
  return invoke<SafeSaveOutcome[]>('save_compressed_batch_cmd', {
    items: params.items,
    mode: params.mode,
    outputDir: params.outputDir,
  });
}

// --- Edit PDF, Signatures, Annotations, Forms & Crash Recovery ---

export async function inspectEditableOverlay(
  path: string
): Promise<EditableOverlayState> {
  if (!isTauriRuntime()) {
    return { addedTexts: [], addedImages: [], annotations: [] };
  }
  return invoke<EditableOverlayState>('inspect_editable_overlay_cmd', { path });
}

export async function sampleRegionBackground(
  path: string,
  pageIndex: number,
  rect: NormalizedRect,
  password?: string
): Promise<string> {
  return invoke<string>('sample_region_background_cmd', {
    path,
    pageIndex,
    rect,
    password: password ?? null,
  });
}

export async function inspectPdfFormFields(
  path: string,
  password?: string
): Promise<PdfFormFieldInfo[]> {
  if (!isTauriRuntime()) return [];
  return invoke<PdfFormFieldInfo[]>('inspect_pdf_form_fields_cmd', {
    path,
    password: password ?? null,
  });
}

export async function listSavedSignatures(): Promise<SavedSignatureItem[]> {
  if (!isTauriRuntime()) return [];
  return invoke<SavedSignatureItem[]>('list_saved_signatures_cmd');
}

export async function saveSignatureDataUrl(
  label: string,
  pngDataUrl: string
): Promise<SavedSignatureItem> {
  return invoke<SavedSignatureItem>('save_signature_data_url_cmd', {
    label,
    pngDataUrl,
  });
}

export async function importAndCleanSignatureImage(
  label: string,
  imagePath: string
): Promise<SavedSignatureItem> {
  return invoke<SavedSignatureItem>('import_and_clean_signature_image_cmd', {
    label,
    imagePath,
  });
}

export async function renameSavedSignature(
  id: string,
  newLabel: string
): Promise<string> {
  return invoke<string>('rename_saved_signature_cmd', { id, newLabel });
}

export async function deleteSavedSignature(id: string): Promise<void> {
  await invoke('delete_saved_signature_cmd', { id });
}

export async function readLocalImageDataUrl(
  imagePath: string
): Promise<string> {
  return invoke<string>('read_local_image_data_url_cmd', { imagePath });
}

export async function pickImageFile(
  title = 'Select Image'
): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const selected = await open({
    multiple: false,
    directory: false,
    title,
    filters: [
      { name: 'Images (PNG, JPEG, WebP)', extensions: ['png', 'jpg', 'jpeg', 'webp'] },
    ],
  });
  if (!selected || Array.isArray(selected)) return null;
  return selected;
}

export async function commitPdfEdits(params: {
  request: PdfEditCommitRequest;
  destinationPath?: string;
  replaceOriginalPath?: string;
}): Promise<SafeSaveOutcome> {
  return invoke<SafeSaveOutcome>('commit_pdf_edits_cmd', {
    request: params.request,
    destinationPath: params.destinationPath ?? null,
    replaceOriginalPath: params.replaceOriginalPath ?? null,
  });
}

export async function saveRecoveryDraft(
  sourcePath: string,
  isEncrypted: boolean,
  draftJson: string
): Promise<void> {
  if (!isTauriRuntime() || isEncrypted) return;
  await invoke('save_recovery_draft_cmd', {
    sourcePath,
    isEncrypted,
    draftJson,
  });
}

export async function loadRecoveryDraft(
  sourcePath: string
): Promise<RecoveryDraftEnvelope | null> {
  if (!isTauriRuntime()) return null;
  return invoke<RecoveryDraftEnvelope | null>('load_recovery_draft_cmd', {
    sourcePath,
  });
}

export async function clearRecoveryDraft(sourcePath: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('clear_recovery_draft_cmd', { sourcePath });
}

export function normalizeSaveError(err: unknown): SafeSaveError {
  if (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    'message' in err
  ) {
    const e = err as { code: unknown; message: unknown };
    return {
      code: String(e.code),
      message: String(e.message),
    };
  }
  return {
    code: 'IO_ERROR',
    message: typeof err === 'string' ? err : String(err),
  };
}

// --- Native Dialogs & Window Events ---

export async function pickPdfFiles(multiple = false): Promise<string[]> {
  if (!isTauriRuntime()) return [];
  const selected = await open({
    multiple,
    directory: false,
    title: multiple ? 'Select PDF Files' : 'Open PDF File',
    filters: [{ name: 'PDF Documents', extensions: ['pdf'] }],
  });
  if (!selected) return [];
  return Array.isArray(selected) ? selected : [selected];
}

export async function pickFolder(title = 'Select Folder'): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const selected = await open({
    multiple: false,
    directory: true,
    title,
  });
  if (!selected || Array.isArray(selected)) return null;
  return selected;
}

export async function subscribeCliOpenPdf(
  onOpenPath: (pdfPath: string) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => { };
  return listen<string>('cli-open-pdf', (event) => {
    if (event.payload) onOpenPath(event.payload);
  });
}

export async function subscribeLibraryUpdated(
  onUpdated: () => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => { };
  return listen('library-updated', () => {
    onUpdated();
  });
}

const IMAGE_DROP_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'];

function isSupportedImagePath(p: string): boolean {
  const lower = p.toLowerCase();
  return IMAGE_DROP_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export async function subscribeNativeFileDrop(handlers: {
  onHoverChange: (hovering: boolean) => void;
  onDropPdfPaths: (paths: string[]) => void;
  onDropImagePaths?: (paths: string[]) => void;
  onDropNonPdf?: (rejectedCount: number) => void;
}): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return getCurrentWebview().onDragDropEvent((event) => {
    const payload = event.payload;
    if (payload.type === 'enter' || payload.type === 'over') {
      handlers.onHoverChange(true);
    } else if (payload.type === 'leave') {
      handlers.onHoverChange(false);
    } else if (payload.type === 'drop') {
      handlers.onHoverChange(false);
      const pdfs: string[] = [];
      const images: string[] = [];
      let rejected = 0;
      for (const p of payload.paths) {
        if (p.toLowerCase().endsWith('.pdf')) {
          pdfs.push(p);
        } else if (handlers.onDropImagePaths && isSupportedImagePath(p)) {
          images.push(p);
        } else {
          rejected += 1;
        }
      }
      if (pdfs.length > 0) {
        handlers.onDropPdfPaths(pdfs);
      }
      if (images.length > 0 && handlers.onDropImagePaths) {
        handlers.onDropImagePaths(images);
      }
      if (rejected > 0 && handlers.onDropNonPdf) {
        handlers.onDropNonPdf(rejected);
      }
    }
  });
}

export async function subscribeWindowCloseRequested(
  shouldBlockClose: () => boolean,
  onBlockedCloseAttempt: (proceedClose: () => void) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  const win = getCurrentWindow();
  let forceClosing = false;
  return win.onCloseRequested((event) => {
    if (forceClosing) return;
    if (shouldBlockClose()) {
      event.preventDefault();
      onBlockedCloseAttempt(() => {
        forceClosing = true;
        void win.destroy();
      });
    }
  });
}
