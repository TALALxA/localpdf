use crate::pdf::engine::PdfQuickSummary;
use crate::settings::{strip_win_verbatim_prefix, AppSettings, ThemePreference};
use crate::AppState;
use serde::Serialize;
use std::path::Path;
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
    state.settings.add_linked_folder(&folder_path)
}

#[tauri::command]
pub fn remove_linked_folder(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<AppSettings, String> {
    state.settings.remove_linked_folder(&folder_path)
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
pub fn inspect_pdf_summary(
    state: State<'_, AppState>,
    path: String,
    password: Option<String>,
) -> PdfQuickSummary {
    state
        .pdf_engine
        .inspect_pdf_summary(Path::new(&path), password)
}
