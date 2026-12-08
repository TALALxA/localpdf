pub mod cli_open;
pub mod commands;
pub mod pdf;
pub mod settings;

use crate::cli_open::extract_pdf_arg;
use crate::pdf::engine::PdfEngine;
use crate::settings::{resolve_data_dir_from_exe, SettingsStore};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{Emitter, Manager};

pub struct AppState {
    pub settings: SettingsStore,
    pub pdf_engine: PdfEngine,
    pub startup_open_pdf: Mutex<Option<String>>,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from));
    let cwd = std::env::current_dir().ok();

    let startup_pdf = extract_pdf_arg(
        std::env::args_os().map(|a| a.to_string_lossy().into_owned()),
        cwd.as_deref(),
    );

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd_str| {
            let cwd_path = PathBuf::from(&cwd_str);
            if let Some(pdf_path) = extract_pdf_arg(&argv, Some(&cwd_path)) {
                let _ = app.emit("cli-open-pdf", pdf_path);
            }
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let resolved_data = resolve_data_dir_from_exe(exe_dir.as_deref());
            let settings = SettingsStore::initialize(resolved_data)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

            let resource_dir = app.path().resource_dir().ok();
            let pdf_engine = PdfEngine::discover(resource_dir.as_deref(), exe_dir.as_deref());

            app.manage(AppState {
                settings,
                pdf_engine,
                startup_open_pdf: Mutex::new(startup_pdf),
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_settings,
            commands::set_theme_preference,
            commands::add_linked_folder,
            commands::remove_linked_folder,
            commands::get_engine_health,
            commands::consume_startup_open_pdf,
            commands::inspect_pdf_summary,
        ])
        .run(tauri::generate_context!())
        .expect("error while running LocalPDF Tauri application");
}
