use crate::fs_safe::explorer::{
    create_subfolder, delete_to_recycle_bin, list_folder_contents, move_pdfs_to_folder,
    rename_entry, reveal_in_explorer, FolderContents,
};
use crate::index::db::{IndexedPdfRecord, LibrarySearchHit};
use crate::settings::{AppSettings, ThemePreference};
use crate::AppState;
use std::path::{Path, PathBuf};
use std::sync::Arc;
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
    let _ = state
        .db
        .prune_untracked_outside_folders(&updated.linked_folders);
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
    let linked = state.settings.get().linked_folders;
    tauri::async_runtime::spawn_blocking(move || {
        db.remove_from_recents(&paths)?;
        let _ = db.prune_untracked_outside_folders(&linked);
        Ok(())
    })
    .await
    .map_err(|e| format!("Remove recents worker error: {e}"))?
}

#[tauri::command]
pub async fn clear_recents_cmd(state: State<'_, AppState>) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    let linked = state.settings.get().linked_folders;
    tauri::async_runtime::spawn_blocking(move || {
        db.clear_all_recents()?;
        let _ = db.prune_untracked_outside_folders(&linked);
        Ok(())
    })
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
    let linked = state.settings.get().linked_folders;
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        if p.is_file() {
            let _ = crate::index::watcher::index_single_pdf_if_needed(p, &db, &engine);
        }
        let norm = crate::index::db::normalize_path_str(p);
        let is_fav = db.toggle_favorite(&norm)?;
        if !is_fav {
            let _ = db.prune_untracked_outside_folders(&linked);
        }
        Ok(is_fav)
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
