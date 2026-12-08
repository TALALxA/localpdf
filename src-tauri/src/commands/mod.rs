use crate::fs_safe::explorer::{
    create_subfolder, delete_to_recycle_bin, list_folder_contents, move_pdfs_to_folder,
    rename_entry, reveal_in_explorer, FolderContents,
};
use crate::fs_safe::transaction::{
    suggest_non_colliding_copy_path, SafeSaveError, SafeSaveOutcome, SaveMode,
};
use crate::index::db::{IndexedPdfRecord, LibrarySearchHit};
use crate::pdf::compress::{
    compress_pdf_in_memory, render_in_memory_pdf_page_png, save_compressed_batch_to_dir,
    save_compressed_output, CachedCompressionEntry, CompressInputItem, CompressionAnalysisItem,
    CompressionMode,
};
use crate::pdf::engine::PdfQuickSummary;
use crate::pdf::merge_split::{
    execute_assemble_and_save, execute_split_pdf, PageRecipeItem, SourcePdfInput,
    SplitExecutionResult, SplitModeSpec,
};
use crate::pdf::viewer::{InDocSearchMatch, PdfDocumentInfo};
use crate::settings::{strip_win_verbatim_prefix, AppSettings, ThemePreference};
use crate::AppState;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::ipc::Response;
use tauri::State;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineHealth {
    pub pdfium_loaded: bool,
    pub pdfium_path: String,
    pub app_version: String,
    pub is_portable: bool,
    pub data_dir: String,
}

#[tauri::command]
pub fn get_app_settings(state: State<'_, AppState>) -> AppSettings {
    state.settings.get()
}

#[tauri::command]
pub fn set_theme_preference(
    state: State<'_, AppState>,
    theme: ThemePreference,
) -> Result<AppSettings, String> {
    state.settings.set_theme(theme)
}

#[tauri::command]
pub fn add_linked_folder(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<AppSettings, String> {
    let updated = state.settings.add_linked_folder(&folder_path)?;
    state.indexer.sync_watched_folders(&updated.linked_folders);
    Ok(updated)
}

#[tauri::command]
pub fn remove_linked_folder(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<AppSettings, String> {
    let updated = state.settings.remove_linked_folder(&folder_path)?;
    state.indexer.sync_watched_folders(&updated.linked_folders);
    Ok(updated)
}

#[tauri::command]
pub fn rescan_linked_folders(state: State<'_, AppState>) {
    let settings = state.settings.get();
    state.indexer.sync_watched_folders(&settings.linked_folders);
}

#[tauri::command]
pub fn get_engine_health(state: State<'_, AppState>) -> EngineHealth {
    EngineHealth {
        pdfium_loaded: state.pdf_engine.verify_available(),
        pdfium_path: state.pdf_engine.dll_path_display(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        is_portable: state.settings.is_portable(),
        data_dir: strip_win_verbatim_prefix(state.settings.data_dir()),
    }
}

#[tauri::command]
pub fn consume_startup_open_pdf(state: State<'_, AppState>) -> Option<String> {
    state
        .startup_open_pdf
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
}

#[tauri::command]
pub async fn inspect_pdf_summary(
    state: State<'_, AppState>,
    path: String,
    password: Option<String>,
) -> Result<PdfQuickSummary, String> {
    let engine = Arc::clone(&state.pdf_engine);
    tauri::async_runtime::spawn_blocking(move || {
        engine.inspect_pdf_summary(Path::new(&path), password)
    })
    .await
    .map_err(|e| format!("Inspect worker join error: {e}"))
}

// --- Milestone 2: Folder Browser, Search & Filesystem Actions ---

#[tauri::command]
pub async fn browse_folder(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<FolderContents, String> {
    let linked_roots = state.settings.get().linked_folders;
    let db = Arc::clone(&state.db);
    let engine = Arc::clone(&state.pdf_engine);

    tauri::async_runtime::spawn_blocking(move || {
        list_folder_contents(Path::new(&folder_path), &linked_roots, &db, &engine)
    })
    .await
    .map_err(|e| format!("Browse folder worker error: {e}"))?
}

#[tauri::command]
pub fn list_recent_pdfs(state: State<'_, AppState>) -> Result<Vec<IndexedPdfRecord>, String> {
    state.db.list_recents(50)
}

#[tauri::command]
pub fn list_favorite_pdfs(state: State<'_, AppState>) -> Result<Vec<IndexedPdfRecord>, String> {
    state.db.list_favorites()
}

#[tauri::command]
pub fn toggle_favorite_pdf(state: State<'_, AppState>, path: String) -> Result<bool, String> {
    let p = Path::new(&path);
    if p.is_file() {
        let _ = crate::index::watcher::index_single_pdf_if_needed(p, &state.db, &state.pdf_engine);
    }
    let norm = crate::index::db::normalize_path_str(p);
    state.db.toggle_favorite(&norm)
}

#[tauri::command]
pub async fn search_library(
    state: State<'_, AppState>,
    query: String,
) -> Result<Vec<LibrarySearchHit>, String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || db.search(&query, 40))
        .await
        .map_err(|e| format!("Search worker error: {e}"))?
}

#[tauri::command]
pub fn create_subfolder_cmd(parent_dir: String, folder_name: String) -> Result<String, String> {
    create_subfolder(Path::new(&parent_dir), &folder_name)
}

#[tauri::command]
pub fn rename_entry_cmd(
    state: State<'_, AppState>,
    path: String,
    new_name: String,
) -> Result<String, String> {
    let new_path = rename_entry(Path::new(&path), &new_name, &state.db)?;
    let p = PathBuf::from(&new_path);
    if p.is_dir() {
        state
            .indexer
            .sync_watched_folders(&state.settings.get().linked_folders);
    } else if p.is_file() {
        state.indexer.enqueue_file(p);
    }
    Ok(new_path)
}

#[tauri::command]
pub fn move_pdfs_cmd(
    state: State<'_, AppState>,
    pdf_paths: Vec<String>,
    target_dir: String,
) -> Result<Vec<String>, String> {
    move_pdfs_to_folder(&pdf_paths, Path::new(&target_dir), &state.db)
}

#[tauri::command]
pub fn delete_to_recycle_bin_cmd(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<(), String> {
    delete_to_recycle_bin(&paths, &state.db)
}

#[tauri::command]
pub fn reveal_in_explorer_cmd(path: String) -> Result<(), String> {
    reveal_in_explorer(Path::new(&path))
}

// --- Milestone 2: High-DPI Clean PDF Viewer, Binary Page Renderer & Ctrl+F ---

#[tauri::command]
pub async fn get_pdf_document_info(
    state: State<'_, AppState>,
    path: String,
    password: Option<String>,
    record_recent: Option<bool>,
) -> Result<PdfDocumentInfo, String> {
    let engine = Arc::clone(&state.pdf_engine);
    let db = Arc::clone(&state.db);
    let should_record = record_recent.unwrap_or(true);

    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        let info = engine.get_document_info(p, password);
        if should_record && !info.needs_password && info.error_message.is_none() {
            let _ = crate::index::watcher::index_single_pdf_if_needed(p, &db, &engine);
            let _ = db.record_opened(p);
        }
        info
    })
    .await
    .map_err(|e| format!("Document info worker error: {e}"))
}

#[tauri::command]
pub async fn render_pdf_page_png(
    state: State<'_, AppState>,
    path: String,
    page_index: u32,
    target_width_px: u32,
    password: Option<String>,
) -> Result<Response, String> {
    let engine = Arc::clone(&state.pdf_engine);
    let thumbs_dir = state.thumbnails_dir.clone();

    let png_bytes = tauri::async_runtime::spawn_blocking(move || {
        engine.render_page_png(
            Path::new(&path),
            page_index,
            target_width_px,
            password,
            Some(thumbs_dir.as_path()),
        )
    })
    .await
    .map_err(|e| format!("Render worker error: {e}"))??;

    Ok(Response::new(png_bytes))
}

#[tauri::command]
pub async fn search_in_pdf(
    state: State<'_, AppState>,
    path: String,
    query: String,
    password: Option<String>,
) -> Result<Vec<InDocSearchMatch>, String> {
    let engine = Arc::clone(&state.pdf_engine);
    tauri::async_runtime::spawn_blocking(move || {
        engine.search_in_document(Path::new(&path), &query, password)
    })
    .await
    .map_err(|e| format!("In-document search worker error: {e}"))?
}

// --- Milestone 3: Safe Save Suggestions + Merge, Organize Pages & Split ---

#[tauri::command]
pub fn suggest_output_copy_path(source_path: String, suffix: String) -> String {
    let suggested = suggest_non_colliding_copy_path(Path::new(&source_path), &suffix);
    strip_win_verbatim_prefix(&suggested)
}

#[tauri::command]
pub async fn assemble_pdf_cmd(
    state: State<'_, AppState>,
    sources: Vec<SourcePdfInput>,
    items: Vec<PageRecipeItem>,
    destination_path: Option<String>,
    replace_original_path: Option<String>,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    let save_mode = if let Some(orig) = replace_original_path {
        SaveMode::ReplaceOriginal {
            original_path: PathBuf::from(orig),
        }
    } else if let Some(dest) = destination_path {
        SaveMode::SaveAsCopy {
            destination_path: PathBuf::from(dest),
        }
    } else {
        return Err(SafeSaveError::io_error(
            "No output destination path provided.",
        ));
    };

    let engine = Arc::clone(&state.pdf_engine);
    let indexer = Arc::clone(&state.indexer);

    let outcome = tauri::async_runtime::spawn_blocking(move || {
        execute_assemble_and_save(&engine, &sources, &items, save_mode)
    })
    .await
    .map_err(|e| SafeSaveError::io_error(format!("Assemble worker error: {e}")))??;

    indexer.enqueue_file(PathBuf::from(&outcome.saved_path));
    Ok(outcome)
}

#[tauri::command]
pub async fn split_pdf_cmd(
    state: State<'_, AppState>,
    source: SourcePdfInput,
    split_spec: SplitModeSpec,
    single_output_file: Option<String>,
    output_dir: Option<String>,
    create_subfolder: bool,
) -> Result<SplitExecutionResult, SafeSaveError> {
    let engine = Arc::clone(&state.pdf_engine);
    let indexer = Arc::clone(&state.indexer);

    let res = tauri::async_runtime::spawn_blocking(move || {
        execute_split_pdf(
            &engine,
            &source,
            &split_spec,
            single_output_file.as_deref().map(Path::new),
            output_dir.as_deref().map(Path::new),
            create_subfolder,
        )
    })
    .await
    .map_err(|e| SafeSaveError::io_error(format!("Split worker error: {e}")))??;

    for f in &res.files {
        indexer.enqueue_file(PathBuf::from(&f.saved_path));
    }
    Ok(res)
}

// --- Milestone 4: Compress PDF (3 Presets + < 2 MB Portal Mode + Side-by-Side Preview) ---

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchSaveCompressItem {
    pub preview_id: String,
    pub source: CompressInputItem,
}

#[tauri::command]
pub async fn analyze_compress_batch_cmd(
    state: State<'_, AppState>,
    inputs: Vec<CompressInputItem>,
    mode: CompressionMode,
) -> Result<Vec<CompressionAnalysisItem>, SafeSaveError> {
    let engine = Arc::clone(&state.pdf_engine);
    let cache = Arc::clone(&state.compression_cache);

    tauri::async_runtime::spawn_blocking(move || {
        let mut results = Vec::with_capacity(inputs.len());
        for item in inputs {
            let (compressed_bytes, mut analysis) = compress_pdf_in_memory(
                &engine,
                Path::new(&item.path),
                item.password,
                mode,
            )?;
            let preview_id = cache.insert(CachedCompressionEntry {
                source_path: analysis.source_path.clone(),
                page_count: analysis.page_count,
                compressed_bytes,
            });
            analysis.preview_id = preview_id;
            results.push(analysis);
        }
        Ok(results)
    })
    .await
    .map_err(|e| SafeSaveError::io_error(format!("Compression worker error: {e}")))?
}

#[tauri::command]
pub async fn render_compressed_preview_page_png(
    state: State<'_, AppState>,
    preview_id: String,
    page_index: u32,
    target_width_px: u32,
) -> Result<Response, String> {
    let (_, _, bytes) = state
        .compression_cache
        .get_bytes(&preview_id)
        .ok_or_else(|| "Preview buffer expired; click Re-analyze to refresh preview.".to_string())?;

    let engine = Arc::clone(&state.pdf_engine);
    let png = tauri::async_runtime::spawn_blocking(move || {
        render_in_memory_pdf_page_png(&engine, &bytes, page_index, target_width_px)
    })
    .await
    .map_err(|e| format!("Preview render worker error: {e}"))??;

    Ok(Response::new(png))
}

#[tauri::command]
pub async fn save_compressed_single_cmd(
    state: State<'_, AppState>,
    preview_id: String,
    source: CompressInputItem,
    mode: CompressionMode,
    destination_path: Option<String>,
    replace_original_path: Option<String>,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    let save_mode = if let Some(orig) = replace_original_path {
        SaveMode::ReplaceOriginal {
            original_path: PathBuf::from(orig),
        }
    } else if let Some(dest) = destination_path {
        SaveMode::SaveAsCopy {
            destination_path: PathBuf::from(dest),
        }
    } else {
        return Err(SafeSaveError::io_error(
            "No output destination path provided.",
        ));
    };

    let cached = state.compression_cache.get_bytes(&preview_id);
    let engine = Arc::clone(&state.pdf_engine);
    let indexer = Arc::clone(&state.indexer);

    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let (page_count, bytes) = match cached {
            Some((_, pc, b)) => (pc, b),
            None => {
                let (b, analysis) = compress_pdf_in_memory(
                    &engine,
                    Path::new(&source.path),
                    source.password,
                    mode,
                )?;
                (analysis.page_count, b)
            }
        };
        save_compressed_output(&engine, &bytes, page_count, save_mode)
    })
    .await
    .map_err(|e| SafeSaveError::io_error(format!("Save compressed worker error: {e}")))??;

    indexer.enqueue_file(PathBuf::from(&outcome.saved_path));
    Ok(outcome)
}

#[tauri::command]
pub async fn save_compressed_batch_cmd(
    state: State<'_, AppState>,
    items: Vec<BatchSaveCompressItem>,
    mode: CompressionMode,
    output_dir: String,
) -> Result<Vec<SafeSaveOutcome>, SafeSaveError> {
    let engine = Arc::clone(&state.pdf_engine);
    let cache = Arc::clone(&state.compression_cache);
    let indexer = Arc::clone(&state.indexer);

    let outcomes = tauri::async_runtime::spawn_blocking(move || {
        let mut prepared: Vec<(String, u32, Vec<u8>)> = Vec::with_capacity(items.len());
        for entry in items {
            if let Some((src_path, pc, bytes)) = cache.get_bytes(&entry.preview_id) {
                prepared.push((src_path, pc, bytes));
            } else {
                let (bytes, analysis) = compress_pdf_in_memory(
                    &engine,
                    Path::new(&entry.source.path),
                    entry.source.password,
                    mode,
                )?;
                prepared.push((analysis.source_path, analysis.page_count, bytes));
            }
        }
        save_compressed_batch_to_dir(&engine, &prepared, Path::new(&output_dir))
    })
    .await
    .map_err(|e| SafeSaveError::io_error(format!("Batch save worker error: {e}")))??;

    for out in &outcomes {
        indexer.enqueue_file(PathBuf::from(&out.saved_path));
    }
    Ok(outcomes)
}
