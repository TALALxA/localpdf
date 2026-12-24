use crate::index::db::{file_size_and_mtime, normalize_path_str, IndexedPdfRecord, LibraryDb};
use crate::index::watcher::{is_pdf_path, should_skip_dir_or_file, LibraryIndexer};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubfolderEntry {
    pub name: String,
    pub path: String,
    pub mtime_secs: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderContents {
    pub folder_path: String,
    pub parent_path: Option<String>,
    pub subfolders: Vec<SubfolderEntry>,
    pub files: Vec<IndexedPdfRecord>,
}

/// Lists real subfolders and PDFs in `dir_path` immediately without blocking on PDFium,
/// enqueueing any unindexed/changed PDFs onto the background indexer so metadata updates live.
pub fn list_folder_contents(
    dir_path: &Path,
    linked_roots: &[String],
    db: &LibraryDb,
    indexer: Option<&LibraryIndexer>,
) -> Result<FolderContents, String> {
    if !dir_path.is_dir() {
        return Err(format!("Folder does not exist: {:?}", dir_path));
    }
    let norm_dir = normalize_path_str(dir_path);

    let entries = fs::read_dir(dir_path)
        .map_err(|e| format!("Failed to read folder {:?}: {e}", dir_path))?;

    let indexed_rows = db.list_files_in_dir(&norm_dir)?;
    let mut by_lower_path: HashMap<String, IndexedPdfRecord> = indexed_rows
        .into_iter()
        .map(|rec| (rec.path.to_ascii_lowercase(), rec))
        .collect();

    let mut subfolders = Vec::new();
    let mut files = Vec::new();
    let mut next_temp_id: i64 = -1;

    for entry in entries.flatten() {
        let p = entry.path();
        let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if should_skip_dir_or_file(name) {
            continue;
        }
        if p.is_dir() {
            let (_, mtime_secs) = file_size_and_mtime(&p);
            subfolders.push(SubfolderEntry {
                name: name.to_string(),
                path: normalize_path_str(&p),
                mtime_secs,
            });
        } else if p.is_file() && is_pdf_path(&p) {
            let norm_p = normalize_path_str(&p);
            let key = norm_p.to_ascii_lowercase();
            let (file_size, mtime_secs) = file_size_and_mtime(&p);
            if let Some(mut existing) = by_lower_path.remove(&key) {
                if existing.file_size != file_size || existing.mtime_secs != mtime_secs {
                    existing.file_size = file_size;
                    existing.mtime_secs = mtime_secs;
                    if let Some(idx) = indexer {
                        idx.enqueue_file(p);
                    }
                }
                files.push(existing);
            } else {
                let file_name = name.to_string();
                if let Some(idx) = indexer {
                    idx.enqueue_file(p);
                }
                files.push(IndexedPdfRecord {
                    id: next_temp_id,
                    path: norm_p,
                    parent_dir: norm_dir.clone(),
                    file_name,
                    file_size,
                    mtime_secs,
                    page_count: None,
                    title: None,
                    author: None,
                    is_encrypted: false,
                    has_text_layer: false,
                    is_valid: true,
                    is_favorite: false,
                    last_opened_at: None,
                });
                next_temp_id -= 1;
            }
        }
    }

    subfolders.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    files.sort_by(|a, b| a.file_name.to_lowercase().cmp(&b.file_name.to_lowercase()));

    // Allow navigating up to parent only if still inside one of the user's linked roots
    let is_linked_root = linked_roots
        .iter()
        .any(|root| normalize_path_str(Path::new(root)).eq_ignore_ascii_case(&norm_dir));

    let parent_path = if is_linked_root {
        None
    } else {
        dir_path.parent().map(normalize_path_str)
    };

    Ok(FolderContents {
        folder_path: norm_dir,
        parent_path,
        subfolders,
        files,
    })
}

pub fn validate_windows_entry_name(raw_name: &str) -> Result<String, String> {
    let trimmed = raw_name.trim();
    if trimmed.is_empty() {
        return Err("Name cannot be empty.".to_string());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("Invalid folder or file name.".to_string());
    }
    if trimmed.ends_with('.') || trimmed.ends_with(' ') {
        return Err("Windows names cannot end with a period or space.".to_string());
    }

    const FORBIDDEN: &[char] = &['<', '>', ':', '"', '/', '\\', '|', '?', '*'];
    if trimmed
        .chars()
        .any(|c| FORBIDDEN.contains(&c) || c.is_control())
    {
        return Err("Name contains characters not allowed on Windows (< > : \" / \\ | ? *).".to_string());
    }

    let stem = trimmed
        .split('.')
        .next()
        .unwrap_or(trimmed)
        .to_ascii_uppercase();
    const RESERVED: &[&str] = &[
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    if RESERVED.contains(&stem.as_str()) {
        return Err(format!("'{trimmed}' is a reserved Windows device name."));
    }

    Ok(trimmed.to_string())
}

pub fn create_subfolder(parent_dir: &Path, folder_name: &str) -> Result<String, String> {
    if !parent_dir.is_dir() {
        return Err("Parent directory does not exist.".to_string());
    }
    let clean_name = validate_windows_entry_name(folder_name)?;
    let target = parent_dir.join(&clean_name);
    if target.exists() {
        return Err(format!("'{clean_name}' already exists in this folder."));
    }
    fs::create_dir(&target)
        .map_err(|e| format!("Failed to create subfolder '{clean_name}': {e}"))?;
    Ok(normalize_path_str(&target))
}

pub fn rename_entry(path: &Path, new_name: &str, db: &LibraryDb) -> Result<String, String> {
    if !path.exists() {
        return Err("The item to rename no longer exists on disk.".to_string());
    }
    let parent = path
        .parent()
        .ok_or_else(|| "Cannot rename root directory.".to_string())?;

    let mut clean_name = validate_windows_entry_name(new_name)?;
    let was_file = path.is_file();
    if was_file && is_pdf_path(path) && !clean_name.to_ascii_lowercase().ends_with(".pdf") {
        clean_name.push_str(".pdf");
    }

    let target = parent.join(&clean_name);
    let old_norm = normalize_path_str(path);
    let target_norm = normalize_path_str(&target);
    let same_case_insensitive = old_norm.eq_ignore_ascii_case(&target_norm);

    if !same_case_insensitive && target.exists() {
        return Err(format!("'{clean_name}' already exists in this folder."));
    }

    fs::rename(path, &target).map_err(|e| {
        format!(
            "Failed to rename item (check if the PDF is open in another app): {e}"
        )
    })?;

    if was_file {
        let _ = db.update_path_after_rename_or_move(&old_norm, &target);
    } else {
        // Subfolder renamed: rewrite indexed child paths in-place so Favorites & Recents survive
        let _ = db.update_paths_after_folder_rename(&old_norm, &target);
    }

    Ok(target_norm)
}

pub fn move_pdfs_to_folder(
    pdf_paths: &[String],
    target_dir: &Path,
    db: &LibraryDb,
) -> Result<Vec<String>, String> {
    if !target_dir.is_dir() {
        return Err("Destination folder does not exist.".to_string());
    }
    let norm_target_dir = normalize_path_str(target_dir);

    // Pre-flight check so a batch move never fails half-way on a filename collision
    let mut planned: Vec<(PathBuf, String, PathBuf)> = Vec::with_capacity(pdf_paths.len());
    for raw in pdf_paths {
        let src = PathBuf::from(raw);
        if !src.is_file() {
            return Err(format!("Source file does not exist: {raw}"));
        }
        let old_norm = normalize_path_str(&src);
        let file_name = src
            .file_name()
            .ok_or_else(|| format!("Invalid filename: {raw}"))?;
        let dst = target_dir.join(file_name);

        if src.parent().map(normalize_path_str).as_deref() == Some(norm_target_dir.as_str()) {
            continue;
        }
        if dst.exists() {
            return Err(format!(
                "'{}' already exists in the destination folder.",
                file_name.to_string_lossy()
            ));
        }
        planned.push((src, old_norm, dst));
    }

    let mut moved_paths = Vec::with_capacity(planned.len());
    for (src, old_norm, dst) in planned {
        move_single_file_safe(&src, &dst)?;
        let _ = db.update_path_after_rename_or_move(&old_norm, &dst);
        moved_paths.push(normalize_path_str(&dst));
    }

    Ok(moved_paths)
}

fn move_single_file_safe(src: &Path, dst: &Path) -> Result<(), String> {
    match fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(rename_err) => {
            // Handle Windows cross-drive moves (ERROR_NOT_SAME_DEVICE = os error 17)
            if rename_err.raw_os_error() == Some(17) {
                let src_len = fs::metadata(src)
                    .map_err(|e| format!("Failed to inspect source PDF: {e}"))?
                    .len();
                let copied = fs::copy(src, dst)
                    .map_err(|e| format!("Cross-drive copy failed: {e}"))?;
                if copied != src_len {
                    let _ = fs::remove_file(dst);
                    return Err("Cross-drive copy byte-count mismatch; move aborted safely.".to_string());
                }
                if let Ok(dst_file) = fs::File::open(dst) {
                    let _ = dst_file.sync_all();
                }
                fs::remove_file(src).map_err(|e| {
                    format!("Copied to destination, but could not remove source file (is it locked?): {e}")
                })?;
                Ok(())
            } else {
                Err(format!(
                    "Failed to move '{}' (check if it is open in another app): {rename_err}",
                    src.file_name().unwrap_or_default().to_string_lossy()
                ))
            }
        }
    }
}

/// Sends one or more files/folders to the native Windows Recycle Bin (`IFileOperation`).
pub fn delete_to_recycle_bin(paths: &[String], db: &LibraryDb) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    let normalized_inputs: Vec<String> = paths
        .iter()
        .map(|p| normalize_path_str(Path::new(p)))
        .collect();

    let existing: Vec<&String> = normalized_inputs
        .iter()
        .filter(|p| Path::new(p.as_str()).exists())
        .collect();

    if !existing.is_empty() {
        trash::delete_all(&existing).map_err(|e| {
            format!("Failed to move item(s) to Windows Recycle Bin (check if open in another app): {e}")
        })?;
    }

    for norm in &normalized_inputs {
        let _ = db.remove_by_path_prefix(norm);
    }

    Ok(())
}

fn format_explorer_select_raw_arg(path: &Path) -> String {
    let win_path = normalize_path_str(path)
        .replace('/', "\\")
        .replace('"', "");
    format!("/select,\"{win_path}\"")
}

/// Opens Windows File Explorer highlighting the selected file (or opening the folder).
pub fn reveal_in_explorer(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Err("Path does not exist on disk.".to_string());
    }
    let win_path = normalize_path_str(path).replace('/', "\\");
    if path.is_file() {
        let mut cmd = Command::new("explorer.exe");
        #[cfg(windows)]
        {
            cmd.raw_arg(format_explorer_select_raw_arg(path));
        }
        #[cfg(not(windows))]
        {
            cmd.arg(format!("/select,{win_path}"));
        }
        cmd.spawn()
            .map_err(|e| format!("Failed to launch File Explorer: {e}"))?;
    } else {
        Command::new("explorer.exe")
            .arg(&win_path)
            .spawn()
            .map_err(|e| format!("Failed to launch File Explorer: {e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_windows_names_and_performs_collision_safe_rename_and_move() {
        assert!(validate_windows_entry_name("Tax 2026").is_ok());
        assert!(validate_windows_entry_name("bad:name").is_err());
        assert!(validate_windows_entry_name("CON.pdf").is_err());
        assert!(validate_windows_entry_name("trailing.").is_err());

        let tmp = tempfile::tempdir().expect("tempdir");
        let db = LibraryDb::open(&tmp.path().join("index.db")).expect("db");

        let root = tmp.path().join("Docs");
        fs::create_dir_all(&root).expect("root");
        let sub_path = create_subfolder(&root, "Invoices").expect("create subfolder");
        assert!(Path::new(&sub_path).is_dir());

        // Duplicate subfolder must fail cleanly
        assert!(create_subfolder(&root, "Invoices").is_err());

        let file_a = root.join("a.pdf");
        let file_b = root.join("b.pdf");
        fs::write(&file_a, b"%PDF-1.7 A").expect("a");
        fs::write(&file_b, b"%PDF-1.7 B").expect("b");

        // Renaming a.pdf -> b.pdf must be blocked so b.pdf is never overwritten!
        assert!(rename_entry(&file_a, "b.pdf", &db).is_err());
        assert!(file_a.is_file() && file_b.is_file());

        // Valid rename without typing .pdf auto-preserves .pdf extension
        let renamed_a = rename_entry(&file_a, "alpha_statement", &db).expect("valid rename");
        assert!(renamed_a.ends_with("alpha_statement.pdf"));

        // Safe move into Invoices subfolder
        let moved = move_pdfs_to_folder(&[renamed_a], Path::new(&sub_path), &db).expect("move");
        assert_eq!(moved.len(), 1);
        assert!(Path::new(&moved[0]).is_file());

        // Verify explorer `/select,"..."` raw argument keeps `/select,` unquoted even with spaces
        let spaced = root.join("My Folder").join("Invoice 2026.pdf");
        fs::create_dir_all(spaced.parent().unwrap()).expect("mkdir spaced");
        fs::write(&spaced, b"%PDF-1.4\n").expect("write spaced");
        let raw_arg = format_explorer_select_raw_arg(&spaced);
        assert!(raw_arg.starts_with("/select,\""));
        assert!(raw_arg.ends_with("\\My Folder\\Invoice 2026.pdf\""));
        assert!(!raw_arg.contains("\\\\?\\"));
    }
}
