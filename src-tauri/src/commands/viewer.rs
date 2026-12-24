use crate::pdf::print::{print_pdf_with_dialog, PrintDocumentOutcome};
use crate::pdf::viewer::{InDocSearchMatch, PdfDocumentInfo, PdfPageTextSpan};
use crate::AppState;
use std::path::Path;
use std::sync::Arc;
use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, State, WebviewWindow};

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

#[tauri::command]
pub async fn get_pdf_page_text_layer_cmd(
    state: State<'_, AppState>,
    path: String,
    page_index: u32,
    password: Option<String>,
) -> Result<Vec<PdfPageTextSpan>, String> {
    let engine = Arc::clone(&state.pdf_engine);
    tauri::async_runtime::spawn_blocking(move || {
        engine.extract_page_text_spans(Path::new(&path), page_index, password)
    })
    .await
    .map_err(|e| format!("Text layer worker error: {e}"))?
}

#[tauri::command]
pub async fn print_pdf_cmd(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    path: String,
    password: Option<String>,
) -> Result<PrintDocumentOutcome, String> {
    #[cfg(windows)]
    let owner_hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    #[cfg(not(windows))]
    let owner_hwnd: isize = {
        let _ = window;
        0
    };

    let engine = Arc::clone(&state.pdf_engine);
    tauri::async_runtime::spawn_blocking(move || {
        print_pdf_with_dialog(&engine, Path::new(&path), password, owner_hwnd, |progress| {
            let _ = app.emit("print-progress", progress);
        })
    })
    .await
    .map_err(|e| format!("Print worker error: {e}"))?
}
