use crate::fs_safe::explorer::{
    create_subfolder, delete_to_recycle_bin, list_folder_contents, move_pdfs_to_folder,
    rename_entry, reveal_in_explorer, FolderContents,
};
use crate::fs_safe::transaction::{
    suggest_non_colliding_copy_path, SafeSaveError, SafeSaveOutcome, SaveMode,
};
use crate::index::db::{IndexedPdfRecord, LibrarySearchHit};
use crate::pdf::editor::{
    clean_uploaded_signature_image_file, clear_editor_recovery_draft, decode_base64,
    delete_saved_signature, encode_base64, execute_commit_pdf_edits, inspect_pdf_form_fields,
    list_saved_signatures, load_editor_recovery_draft, save_editor_recovery_draft,
    save_signature_png, PdfEditCommitRequest, PdfFormFieldInfo, RecoveryDraftEnvelope,
    SavedSignatureItem,
};
use crate::pdf::compress::{
    compress_pdf_in_memory, compress_pdf_in_memory_cancellable, render_in_memory_pdf_page_png,
    save_compressed_batch_to_dir, save_compressed_output, CachedCompressionEntry,
    CompressInputItem, CompressionAnalysisItem, CompressionMode,
};
use crate::pdf::editable_overlay::{inspect_editable_overlay_from_path, EditableOverlayState};
use crate::pdf::merge_split::{
    execute_assemble_and_save, execute_split_pdf, PageRecipeItem, SourcePdfInput,
    SplitExecutionResult, SplitModeSpec,
};
use crate::pdf::text_edit::sample_region_background_hex;
use crate::pdf::viewer::{InDocSearchMatch, NormalizedRect, PdfDocumentInfo};
use crate::settings::{strip_win_verbatim_prefix, AppSettings, ThemePreference};
use crate::AppState;
use image::ImageEncoder;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::ipc::Response;
use tauri::State;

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
pub fn consume_startup_open_pdf(state: State<'_, AppState>) -> Option<String> {
    state
        .startup_open_pdf
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
}

// --- Folder Browser, Search & Filesystem Actions ---

#[tauri::command]
pub async fn browse_folder(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<FolderContents, String> {
    let linked_roots = state.settings.get().linked_folders;
    let db = Arc::clone(&state.db);
    let indexer = Arc::clone(&state.indexer);

    tauri::async_runtime::spawn_blocking(move || {
        list_folder_contents(Path::new(&folder_path), &linked_roots, &db, Some(&indexer))
    })
    .await
    .map_err(|e| format!("Browse folder worker error: {e}"))?
}

#[tauri::command]
pub async fn list_recent_pdfs(state: State<'_, AppState>) -> Result<Vec<IndexedPdfRecord>, String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || db.list_recents(50))
        .await
        .map_err(|e| format!("Recent PDFs worker error: {e}"))?
}

#[tauri::command]
pub async fn remove_from_recents_cmd(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || db.remove_from_recents(&paths))
        .await
        .map_err(|e| format!("Remove recents worker error: {e}"))?
}

#[tauri::command]
pub async fn clear_recents_cmd(state: State<'_, AppState>) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || db.clear_all_recents())
        .await
        .map_err(|e| format!("Clear recents worker error: {e}"))?
}

#[tauri::command]
pub async fn list_favorite_pdfs(
    state: State<'_, AppState>,
) -> Result<Vec<IndexedPdfRecord>, String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || db.list_favorites())
        .await
        .map_err(|e| format!("Favorite PDFs worker error: {e}"))?
}

#[tauri::command]
pub async fn toggle_favorite_pdf(
    state: State<'_, AppState>,
    path: String,
) -> Result<bool, String> {
    let db = Arc::clone(&state.db);
    let engine = Arc::clone(&state.pdf_engine);
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        if p.is_file() {
            let _ = crate::index::watcher::index_single_pdf_if_needed(p, &db, &engine);
        }
        let norm = crate::index::db::normalize_path_str(p);
        db.toggle_favorite(&norm)
    })
    .await
    .map_err(|e| format!("Toggle favorite worker error: {e}"))?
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
pub async fn create_subfolder_cmd(
    parent_dir: String,
    folder_name: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        create_subfolder(Path::new(&parent_dir), &folder_name)
    })
    .await
    .map_err(|e| format!("Create subfolder worker error: {e}"))?
}

#[tauri::command]
pub async fn rename_entry_cmd(
    state: State<'_, AppState>,
    path: String,
    new_name: String,
) -> Result<String, String> {
    let db = Arc::clone(&state.db);
    let new_path = tauri::async_runtime::spawn_blocking(move || {
        rename_entry(Path::new(&path), &new_name, &db)
    })
    .await
    .map_err(|e| format!("Rename worker error: {e}"))??;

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
pub async fn move_pdfs_cmd(
    state: State<'_, AppState>,
    pdf_paths: Vec<String>,
    target_dir: String,
) -> Result<Vec<String>, String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || {
        move_pdfs_to_folder(&pdf_paths, Path::new(&target_dir), &db)
    })
    .await
    .map_err(|e| format!("Move PDFs worker error: {e}"))?
}

#[tauri::command]
pub async fn delete_to_recycle_bin_cmd(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || delete_to_recycle_bin(&paths, &db))
        .await
        .map_err(|e| format!("Recycle Bin worker error: {e}"))?
}

#[tauri::command]
pub fn reveal_in_explorer_cmd(path: String) -> Result<(), String> {
    reveal_in_explorer(Path::new(&path))
}

// --- PDF Viewer, Binary Page Renderer & In-Document Search ---

#[tauri::command]
pub async fn get_pdf_document_info(
    state: State<'_, AppState>,
    path: String,
    password: Option<String>,
    record_recent: Option<bool>,
) -> Result<PdfDocumentInfo, String> {
    let engine = Arc::clone(&state.pdf_engine);
    let db = Arc::clone(&state.db);
    let linked_folders = state.settings.get().linked_folders;
    let should_record = record_recent.unwrap_or(true);

    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        let info = engine.get_document_info(p, password);
        if should_record && !info.needs_password && info.error_message.is_none() {
            let norm_p = crate::index::db::normalize_path_str(p);
            let norm_lower = norm_p.to_ascii_lowercase();
            let inside_linked = linked_folders.iter().any(|folder| {
                let norm_f = crate::index::db::normalize_path_str(Path::new(folder))
                    .to_ascii_lowercase();
                if norm_lower == norm_f {
                    return true;
                }
                let prefix = if norm_f.ends_with('\\') || norm_f.ends_with('/') {
                    norm_f
                } else {
                    format!("{norm_f}\\")
                };
                norm_lower.starts_with(&prefix)
            });

            if inside_linked {
                let _ = crate::index::watcher::index_single_pdf_if_needed(p, &db, &engine);
            } else if let Ok(fp) = crate::index::db::compute_file_fingerprint(p) {
                // External one-off PDF: record metadata for Recents without indexing body text into global FTS5
                let (file_size, mtime_secs) = crate::index::db::file_size_and_mtime(p);
                let parent_dir = p
                    .parent()
                    .map(crate::index::db::normalize_path_str)
                    .unwrap_or_default();
                let file_name = p
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| norm_p.clone());
                let _ = db.upsert_indexed_pdf(crate::index::db::ExtractedPdfIndexData {
                    path: norm_p,
                    parent_dir,
                    file_name,
                    file_size,
                    mtime_secs,
                    fingerprint: fp,
                    page_count: Some(info.pages.len() as u32),
                    title: info.title.clone(),
                    author: info.author.clone(),
                    is_encrypted: info.is_encrypted,
                    is_valid: true,
                    page_texts: Vec::new(),
                });
            }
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
    strip_overlay: Option<bool>,
) -> Result<Response, String> {
    let engine = Arc::clone(&state.pdf_engine);
    let thumb_cache = Arc::clone(&state.thumbnail_cache);
    let should_strip = strip_overlay.unwrap_or(false);

    let png_bytes = tauri::async_runtime::spawn_blocking(move || {
        engine.render_page_png_with_overlay_mode(
            Path::new(&path),
            page_index,
            target_width_px,
            password,
            Some(thumb_cache.as_ref()),
            should_strip,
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
    match_case: Option<bool>,
    whole_word: Option<bool>,
) -> Result<Vec<InDocSearchMatch>, String> {
    let engine = Arc::clone(&state.pdf_engine);
    let mc = match_case.unwrap_or(false);
    let ww = whole_word.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        engine.search_in_document_with_options(Path::new(&path), &query, password, mc, ww)
    })
    .await
    .map_err(|e| format!("In-document search worker error: {e}"))?
}

// --- Safe Save Suggestions + Merge, Organize Pages & Split ---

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

// --- PDF Compression & Side-by-Side Preview ---

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchSaveCompressItem {
    pub preview_id: String,
    pub source: CompressInputItem,
}

#[tauri::command]
pub fn cancel_compress_analysis_cmd(state: State<'_, AppState>) {
    state.compression_cancel.cancel_active();
    state.compression_cache.clear();
}

#[tauri::command]
pub async fn analyze_compress_batch_cmd(
    state: State<'_, AppState>,
    inputs: Vec<CompressInputItem>,
    mode: CompressionMode,
) -> Result<Vec<CompressionAnalysisItem>, SafeSaveError> {
    let cancel = state.compression_cancel.begin_job();
    let engine = Arc::clone(&state.pdf_engine);
    let cache = Arc::clone(&state.compression_cache);

    tauri::async_runtime::spawn_blocking(move || {
        let mut results = Vec::with_capacity(inputs.len());
        for item in inputs {
            cancel.check()?;
            let (compressed_bytes, mut analysis) = compress_pdf_in_memory_cancellable(
                &engine,
                Path::new(&item.path),
                item.password,
                mode,
                &cancel,
            )?;
            cancel.check()?;
            let preview_id = cache.insert(CachedCompressionEntry {
                source_path: analysis.source_path.clone(),
                page_count: analysis.page_count,
                compressed_bytes: Arc::new(compressed_bytes),
            });
            analysis.preview_id = preview_id;
            results.push(analysis);
        }
        cancel.check()?;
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
                (analysis.page_count, Arc::new(b))
            }
        };
        save_compressed_output(&engine, bytes.as_slice(), page_count, save_mode)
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
        let mut prepared: Vec<(String, u32, Arc<Vec<u8>>)> = Vec::with_capacity(items.len());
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
                prepared.push((analysis.source_path, analysis.page_count, Arc::new(bytes)));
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

// --- Edit PDF, Signatures, Annotations, Forms & Crash Recovery ---

#[tauri::command]
pub async fn inspect_editable_overlay_cmd(path: String) -> Result<EditableOverlayState, String> {
    tauri::async_runtime::spawn_blocking(move || inspect_editable_overlay_from_path(Path::new(&path)))
        .await
        .map_err(|e| format!("Overlay inspection worker error: {e}"))?
}

#[tauri::command]
pub async fn sample_region_background_cmd(
    state: State<'_, AppState>,
    path: String,
    page_index: u32,
    rect: NormalizedRect,
    password: Option<String>,
) -> Result<String, String> {
    let engine = Arc::clone(&state.pdf_engine);
    tauri::async_runtime::spawn_blocking(move || {
        sample_region_background_hex(&engine, Path::new(&path), page_index, rect, password)
    })
    .await
    .map_err(|e| format!("Sample background worker error: {e}"))?
}

#[tauri::command]
pub async fn inspect_pdf_form_fields_cmd(
    state: State<'_, AppState>,
    path: String,
    password: Option<String>,
) -> Result<Vec<PdfFormFieldInfo>, String> {
    let engine = Arc::clone(&state.pdf_engine);
    tauri::async_runtime::spawn_blocking(move || {
        inspect_pdf_form_fields(&engine, Path::new(&path), password)
    })
    .await
    .map_err(|e| format!("Form inspection worker error: {e}"))?
}

#[tauri::command]
pub async fn list_saved_signatures_cmd(
    state: State<'_, AppState>,
) -> Result<Vec<SavedSignatureItem>, String> {
    let sig_dir = state.signatures_dir.clone();
    tauri::async_runtime::spawn_blocking(move || list_saved_signatures(&sig_dir))
        .await
        .map_err(|e| format!("List signatures worker error: {e}"))?
}

#[tauri::command]
pub async fn save_signature_data_url_cmd(
    state: State<'_, AppState>,
    label: String,
    png_data_url: String,
) -> Result<SavedSignatureItem, String> {
    let sig_dir = state.signatures_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let b64 = png_data_url
            .split_once(";base64,")
            .map(|(_, data)| data)
            .unwrap_or(png_data_url.as_str());
        let png_bytes = decode_base64(b64)?;
        save_signature_png(&sig_dir, &label, &png_bytes)
    })
    .await
    .map_err(|e| format!("Save signature worker error: {e}"))?
}

#[tauri::command]
pub async fn import_and_clean_signature_image_cmd(
    state: State<'_, AppState>,
    label: String,
    image_path: String,
) -> Result<SavedSignatureItem, String> {
    let sig_dir = state.signatures_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let cleaned = clean_uploaded_signature_image_file(Path::new(&image_path))?;
        save_signature_png(&sig_dir, &label, &cleaned)
    })
    .await
    .map_err(|e| format!("Signature import worker error: {e}"))?
}

#[tauri::command]
pub async fn rename_saved_signature_cmd(
    state: State<'_, AppState>,
    id: String,
    new_label: String,
) -> Result<String, String> {
    let sig_dir = state.signatures_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::pdf::editor::rename_saved_signature(&sig_dir, &id, &new_label)
    })
    .await
    .map_err(|e| format!("Rename signature worker error: {e}"))?
}

#[tauri::command]
pub async fn delete_saved_signature_cmd(
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let sig_dir = state.signatures_dir.clone();
    tauri::async_runtime::spawn_blocking(move || delete_saved_signature(&sig_dir, &id))
        .await
        .map_err(|e| format!("Delete signature worker error: {e}"))?
}

#[tauri::command]
pub async fn read_local_image_data_url_cmd(image_path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let raw = std::fs::read(Path::new(&image_path))
            .map_err(|e| format!("Failed reading image file: {e}"))?;
        let img = image::load_from_memory(&raw)
            .map_err(|e| format!("Unsupported image format: {e}"))?;
        let rgba = img.to_rgba8();
        let mut png_buf = Vec::new();
        image::codecs::png::PngEncoder::new(&mut png_buf)
            .write_image(
                rgba.as_raw(),
                rgba.width(),
                rgba.height(),
                image::ColorType::Rgba8.into(),
            )
            .map_err(|e| format!("PNG encode failed: {e}"))?;
        Ok(format!("data:image/png;base64,{}", encode_base64(&png_buf)))
    })
    .await
    .map_err(|e| format!("Read image worker error: {e}"))?
}

#[tauri::command]
pub async fn commit_pdf_edits_cmd(
    state: State<'_, AppState>,
    request: PdfEditCommitRequest,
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
    let recovery_dir = state.recovery_dir.clone();
    let src_path_for_cleanup = PathBuf::from(&request.source_path);

    let outcome = tauri::async_runtime::spawn_blocking(move || {
        execute_commit_pdf_edits(&engine, &request, save_mode)
    })
    .await
    .map_err(|e| SafeSaveError::io_error(format!("Commit edits worker error: {e}")))??;

    clear_editor_recovery_draft(&recovery_dir, &src_path_for_cleanup);
    indexer.enqueue_file(PathBuf::from(&outcome.saved_path));
    Ok(outcome)
}

#[tauri::command]
pub async fn save_recovery_draft_cmd(
    state: State<'_, AppState>,
    source_path: String,
    is_encrypted: bool,
    draft_json: String,
) -> Result<(), String> {
    let recovery_dir = state.recovery_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        save_editor_recovery_draft(
            &recovery_dir,
            Path::new(&source_path),
            is_encrypted,
            &draft_json,
        )
    })
    .await
    .map_err(|e| format!("Save recovery draft worker error: {e}"))?
}

#[tauri::command]
pub async fn load_recovery_draft_cmd(
    state: State<'_, AppState>,
    source_path: String,
) -> Result<Option<RecoveryDraftEnvelope>, String> {
    let recovery_dir = state.recovery_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        load_editor_recovery_draft(&recovery_dir, Path::new(&source_path))
    })
    .await
    .map_err(|e| format!("Load recovery draft worker error: {e}"))
}

#[tauri::command]
pub async fn clear_recovery_draft_cmd(
    state: State<'_, AppState>,
    source_path: String,
) -> Result<(), String> {
    let recovery_dir = state.recovery_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        clear_editor_recovery_draft(&recovery_dir, Path::new(&source_path));
    })
    .await
    .map_err(|e| format!("Clear recovery draft worker error: {e}"))
}
