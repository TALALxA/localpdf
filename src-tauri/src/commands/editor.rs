use crate::fs_safe::transaction::{SafeSaveError, SafeSaveOutcome, SaveMode};
use crate::pdf::editable_overlay::{inspect_editable_overlay_from_path, EditableOverlayState};
use crate::pdf::editor::{
    clean_uploaded_signature_image_file, clear_editor_recovery_draft, decode_base64,
    delete_saved_signature, encode_base64, execute_commit_pdf_edits, inspect_pdf_form_fields,
    list_saved_signatures, load_editor_recovery_draft, rename_saved_signature,
    save_editor_recovery_draft, save_signature_png, PdfEditCommitRequest, PdfFormFieldInfo,
    RecoveryDraftEnvelope, SavedSignatureItem,
};
use crate::pdf::text_edit::sample_region_background_hex;
use crate::pdf::viewer::NormalizedRect;
use crate::AppState;
use image::ImageEncoder;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::State;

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
    tauri::async_runtime::spawn_blocking(move || rename_saved_signature(&sig_dir, &id, &new_label))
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
