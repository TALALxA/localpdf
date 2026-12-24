use crate::fs_safe::transaction::{
    suggest_non_colliding_copy_path, SafeSaveError, SafeSaveOutcome, SaveMode,
};
use crate::pdf::compress::{
    compress_pdf_in_memory, compress_pdf_in_memory_cancellable, render_in_memory_pdf_page_png,
    save_compressed_batch_to_dir, save_compressed_output, CachedCompressionEntry,
    CompressInputItem, CompressionAnalysisItem, CompressionMode,
};
use crate::pdf::images_pdf::{
    execute_export_pdf_to_images, execute_images_to_pdf, render_image_thumbnail_png,
    ExportPdfImagesRequest, ExportPdfImagesResult, ImagesToPdfRequest,
};
use crate::pdf::merge_split::{
    execute_assemble_and_save, execute_split_pdf, PageRecipeItem, SourcePdfInput,
    SplitExecutionResult, SplitModeSpec,
};
use crate::pdf::metadata::{
    execute_update_pdf_metadata, inspect_pdf_metadata, PdfMetadataInfo, UpdatePdfMetadataRequest,
};
use crate::pdf::security::{
    execute_protect_pdf, execute_unlock_pdf, ProtectPdfRequest, UnlockPdfRequest,
};
use crate::settings::strip_win_verbatim_prefix;
use crate::AppState;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, State};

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

// --- Images <-> PDF ---

#[tauri::command]
pub async fn images_to_pdf_cmd(
    state: State<'_, AppState>,
    request: ImagesToPdfRequest,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    let engine = Arc::clone(&state.pdf_engine);
    let indexer = Arc::clone(&state.indexer);

    let outcome =
        tauri::async_runtime::spawn_blocking(move || execute_images_to_pdf(&engine, &request))
            .await
            .map_err(|e| SafeSaveError::io_error(format!("Images-to-PDF worker error: {e}")))??;

    indexer.enqueue_file(PathBuf::from(&outcome.saved_path));
    Ok(outcome)
}

#[tauri::command]
pub async fn export_pdf_to_images_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ExportPdfImagesRequest,
) -> Result<ExportPdfImagesResult, String> {
    let engine = Arc::clone(&state.pdf_engine);
    tauri::async_runtime::spawn_blocking(move || {
        execute_export_pdf_to_images(&engine, &request, |progress| {
            let _ = app.emit("export-images-progress", progress);
        })
    })
    .await
    .map_err(|e| format!("Export images worker error: {e}"))?
}

#[tauri::command]
pub async fn render_image_thumbnail_png_cmd(
    path: String,
    max_dim: Option<u32>,
) -> Result<Response, String> {
    let dim = max_dim.unwrap_or(240);
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        render_image_thumbnail_png(Path::new(&path), dim)
    })
    .await
    .map_err(|e| format!("Image thumbnail worker error: {e}"))??;
    Ok(Response::new(bytes))
}

// --- Password Protect (AES-256) & Unlock PDF ---

#[tauri::command]
pub async fn protect_pdf_cmd(
    state: State<'_, AppState>,
    request: ProtectPdfRequest,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    let engine = Arc::clone(&state.pdf_engine);
    let indexer = Arc::clone(&state.indexer);

    let outcome =
        tauri::async_runtime::spawn_blocking(move || execute_protect_pdf(&engine, &request))
            .await
            .map_err(|e| SafeSaveError::io_error(format!("Protect PDF worker error: {e}")))??;

    indexer.enqueue_file(PathBuf::from(&outcome.saved_path));
    Ok(outcome)
}

#[tauri::command]
pub async fn unlock_pdf_cmd(
    state: State<'_, AppState>,
    request: UnlockPdfRequest,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    let engine = Arc::clone(&state.pdf_engine);
    let indexer = Arc::clone(&state.indexer);

    let outcome =
        tauri::async_runtime::spawn_blocking(move || execute_unlock_pdf(&engine, &request))
            .await
            .map_err(|e| SafeSaveError::io_error(format!("Unlock PDF worker error: {e}")))??;

    indexer.enqueue_file(PathBuf::from(&outcome.saved_path));
    Ok(outcome)
}

// --- Metadata Editor & Privacy Sanitizer ---

#[tauri::command]
pub async fn inspect_pdf_metadata_cmd(
    state: State<'_, AppState>,
    path: String,
    password: Option<String>,
) -> Result<PdfMetadataInfo, String> {
    let engine = Arc::clone(&state.pdf_engine);
    tauri::async_runtime::spawn_blocking(move || {
        inspect_pdf_metadata(&engine, Path::new(&path), password)
    })
    .await
    .map_err(|e| format!("Inspect metadata worker error: {e}"))?
}

#[tauri::command]
pub async fn update_pdf_metadata_cmd(
    state: State<'_, AppState>,
    request: UpdatePdfMetadataRequest,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    let engine = Arc::clone(&state.pdf_engine);
    let indexer = Arc::clone(&state.indexer);

    let outcome = tauri::async_runtime::spawn_blocking(move || {
        execute_update_pdf_metadata(&engine, &request)
    })
    .await
    .map_err(|e| SafeSaveError::io_error(format!("Update metadata worker error: {e}")))??;

    indexer.enqueue_file(PathBuf::from(&outcome.saved_path));
    Ok(outcome)
}
