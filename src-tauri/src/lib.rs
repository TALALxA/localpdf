pub mod cli_open;
pub mod commands;
pub mod fs_safe;
pub mod index;
pub mod pdf;
pub mod settings;

use crate::cli_open::extract_pdf_arg;
use crate::index::db::LibraryDb;
use crate::index::watcher::LibraryIndexer;
use crate::pdf::compress::{CompressionCancelController, CompressionPreviewCache};
use crate::pdf::engine::PdfEngine;
use crate::pdf::viewer::ThumbnailMemoryCache;
use crate::settings::{resolve_data_dir_from_exe, SettingsStore};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};

pub struct AppState {
    pub settings: SettingsStore,
    pub pdf_engine: Arc<PdfEngine>,
    pub db: Arc<LibraryDb>,
    pub indexer: Arc<LibraryIndexer>,
    pub compression_cache: Arc<CompressionPreviewCache>,
    pub compression_cancel: CompressionCancelController,
    pub thumbnail_cache: Arc<ThumbnailMemoryCache>,
    pub signatures_dir: PathBuf,
    pub recovery_dir: PathBuf,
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

            let data_dir = settings.data_dir().to_path_buf();
            let signatures_dir = data_dir.join("signatures");
            let recovery_dir = data_dir.join("recovery");
            let db_path = data_dir.join("index.db");
            crate::pdf::editor::prune_stale_recovery_drafts(
                &recovery_dir,
                14 * 24 * 60 * 60,
            );

            let db = Arc::new(
                LibraryDb::open(&db_path)
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?,
            );

            let resource_dir = app.path().resource_dir().ok();
            let pdf_engine = Arc::new(PdfEngine::discover(
                resource_dir.as_deref(),
                exe_dir.as_deref(),
            ));

            let indexer = LibraryIndexer::start(
                Arc::clone(&db),
                Arc::clone(&pdf_engine),
                Some(app.handle().clone()),
            );
            indexer.sync_watched_folders(&settings.get().linked_folders);

            app.manage(AppState {
                settings,
                pdf_engine,
                db,
                indexer,
                compression_cache: Arc::new(CompressionPreviewCache::new(32)),
                compression_cancel: CompressionCancelController::new(),
                thumbnail_cache: Arc::new(ThumbnailMemoryCache::new(256, 32 * 1024 * 1024)),
                signatures_dir,
                recovery_dir,
                startup_open_pdf: Mutex::new(startup_pdf),
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_settings,
            commands::set_theme_preference,
            commands::add_linked_folder,
            commands::remove_linked_folder,
            commands::consume_startup_open_pdf,
            commands::browse_folder,
            commands::list_recent_pdfs,
            commands::remove_from_recents_cmd,
            commands::clear_recents_cmd,
            commands::list_favorite_pdfs,
            commands::toggle_favorite_pdf,
            commands::search_library,
            commands::create_subfolder_cmd,
            commands::rename_entry_cmd,
            commands::move_pdfs_cmd,
            commands::delete_to_recycle_bin_cmd,
            commands::reveal_in_explorer_cmd,
            commands::get_pdf_document_info,
            commands::render_pdf_page_png,
            commands::search_in_pdf,
            commands::get_pdf_page_text_layer_cmd,
            commands::print_pdf_cmd,
            commands::suggest_output_copy_path,
            commands::assemble_pdf_cmd,
            commands::split_pdf_cmd,
            commands::analyze_compress_batch_cmd,
            commands::cancel_compress_analysis_cmd,
            commands::render_compressed_preview_page_png,
            commands::save_compressed_single_cmd,
            commands::save_compressed_batch_cmd,
            commands::images_to_pdf_cmd,
            commands::export_pdf_to_images_cmd,
            commands::render_image_thumbnail_png_cmd,
            commands::protect_pdf_cmd,
            commands::unlock_pdf_cmd,
            commands::inspect_pdf_metadata_cmd,
            commands::update_pdf_metadata_cmd,
            commands::inspect_editable_overlay_cmd,
            commands::sample_region_background_cmd,
            commands::inspect_pdf_form_fields_cmd,
            commands::list_saved_signatures_cmd,
            commands::save_signature_data_url_cmd,
            commands::import_and_clean_signature_image_cmd,
            commands::rename_saved_signature_cmd,
            commands::delete_saved_signature_cmd,
            commands::read_local_image_data_url_cmd,
            commands::commit_pdf_edits_cmd,
            commands::save_recovery_draft_cmd,
            commands::load_recovery_draft_cmd,
            commands::clear_recovery_draft_cmd,
        ])
        .run(tauri::generate_context!())
        .expect("error while running LocalPDF Tauri application");
}
