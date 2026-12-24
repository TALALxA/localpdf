use crate::index::db::normalize_path_str;
use crate::pdf::engine::PdfEngine;
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use uuid::Uuid;

#[cfg(target_os = "windows")]
use std::os::windows::fs::OpenOptionsExt;

#[derive(Debug, Clone)]
pub enum SaveMode {
    SaveAsCopy { destination_path: PathBuf },
    ReplaceOriginal { original_path: PathBuf },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeSaveOutcome {
    pub saved_path: String,
    pub page_count: u32,
    pub file_size_bytes: u64,
    pub replaced_original_to_recycle_bin: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SafeSaveErrorCode {
    TargetLocked,
    VerifyFailed,
    Cancelled,
    IoError,
}

impl SafeSaveErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::TargetLocked => "TARGET_LOCKED",
            Self::VerifyFailed => "VERIFY_FAILED",
            Self::Cancelled => "CANCELLED",
            Self::IoError => "IO_ERROR",
        }
    }
}

impl PartialEq<&str> for SafeSaveErrorCode {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, thiserror::Error)]
#[serde(rename_all = "camelCase")]
#[error("{message}")]
pub struct SafeSaveError {
    pub code: SafeSaveErrorCode,
    pub message: String,
}

impl SafeSaveError {
    pub fn cancelled() -> Self {
        Self {
            code: SafeSaveErrorCode::Cancelled,
            message: "Operation cancelled.".to_string(),
        }
    }

    pub fn target_locked(path: &Path) -> Self {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string_lossy().into_owned());
        Self {
            code: SafeSaveErrorCode::TargetLocked,
            message: format!(
                "'{name}' is currently open in another program. Close it and click Retry, or use Save as Copy instead."
            ),
        }
    }

    pub fn verify_failed(msg: impl Into<String>) -> Self {
        Self {
            code: SafeSaveErrorCode::VerifyFailed,
            message: msg.into(),
        }
    }

    pub fn io_error(msg: impl Into<String>) -> Self {
        Self {
            code: SafeSaveErrorCode::IoError,
            message: msg.into(),
        }
    }
}

/// Suggests a collision-free output path next to `source_path`, e.g.
/// `report.pdf` + `"_compressed"` -> `report_compressed.pdf` (or `report_compressed (2).pdf`).
pub fn suggest_non_colliding_copy_path(source_path: &Path, suffix: &str) -> PathBuf {
    let parent = source_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let stem = source_path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "document".to_string());

    let first_candidate = parent.join(format!("{stem}{suffix}.pdf"));
    if !first_candidate.exists() {
        return first_candidate;
    }

    for counter in 2..10_000 {
        let candidate = parent.join(format!("{stem}{suffix} ({counter}).pdf"));
        if !candidate.exists() {
            return candidate;
        }
    }

    parent.join(format!("{stem}{suffix}_{}.pdf", Uuid::new_v4().simple()))
}

/// Suggests a collision-free directory path (e.g. for multi-file Split output `<stem>_split`).
pub fn suggest_non_colliding_dir_path(parent_dir: &Path, base_folder_name: &str) -> PathBuf {
    let first = parent_dir.join(base_folder_name);
    if !first.exists() {
        return first;
    }
    for counter in 2..10_000 {
        let candidate = parent_dir.join(format!("{base_folder_name} ({counter})"));
        if !candidate.exists() {
            return candidate;
        }
    }
    parent_dir.join(format!("{base_folder_name}_{}", Uuid::new_v4().simple()))
}

/// Checks if an existing file on Windows is currently held open by any other process
/// by requesting exclusive `share_mode(0)` read+write access and releasing immediately.
pub fn check_file_not_locked(path: &Path) -> Result<(), SafeSaveError> {
    if !path.exists() {
        return Ok(());
    }

    let mut opts = OpenOptions::new();
    opts.read(true).write(true);

    #[cfg(target_os = "windows")]
    {
        opts.share_mode(0);
    }

    match opts.open(path) {
        Ok(_handle) => Ok(()),
        Err(err) => {
            // Windows ERROR_SHARING_VIOLATION (32) or ERROR_LOCK_VIOLATION (33)
            if matches!(err.raw_os_error(), Some(32) | Some(33)) {
                Err(SafeSaveError::target_locked(path))
            } else if err.kind() == std::io::ErrorKind::PermissionDenied {
                Err(SafeSaveError::io_error(format!(
                    "Permission denied writing to {:?} (check if the file is read-only or open in another program).",
                    path
                )))
            } else {
                Err(SafeSaveError::io_error(format!(
                    "Cannot access target file {:?}: {err}",
                    path
                )))
            }
        }
    }
}

/// Executes the full safe-save transaction:
/// 1. Writes `pdf_bytes` to a hidden `.tmp` file on the target volume + `sync_all()`.
/// 2. Re-opens `.tmp` with PDFium to verify valid header/xref, expected page count (> 0),
///    and readable Page 1 dimensions.
/// 3. Pre-checks Windows file locks (`ERROR_SHARING_VIOLATION`) if replacing an existing file.
/// 4. Moves any replaced file to the Windows Recycle Bin (`trash::delete`) before atomic `rename`.
pub fn commit_pdf_bytes_safely(
    pdf_bytes: &[u8],
    expected_pages: u32,
    mode: SaveMode,
    pdf_engine: &PdfEngine,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    commit_pdf_bytes_safely_with_password(pdf_bytes, expected_pages, mode, pdf_engine, None)
}

pub fn commit_pdf_bytes_safely_with_password(
    pdf_bytes: &[u8],
    expected_pages: u32,
    mode: SaveMode,
    pdf_engine: &PdfEngine,
    verify_password: Option<&str>,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    if expected_pages == 0 {
        return Err(SafeSaveError::verify_failed(
            "Refusing to save a PDF with 0 pages.",
        ));
    }
    if pdf_bytes.len() < 16 || !pdf_bytes.starts_with(b"%PDF-") {
        return Err(SafeSaveError::verify_failed(
            "Generated output does not have a valid %PDF- header.",
        ));
    }

    let (target_path, is_replace_original) = match &mode {
        SaveMode::SaveAsCopy { destination_path } => {
            let mut p = destination_path.clone();
            let has_pdf_ext = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("pdf"))
                .unwrap_or(false);
            if !has_pdf_ext {
                let mut os = p.into_os_string();
                os.push(".pdf");
                p = PathBuf::from(os);
            }
            (p, false)
        }
        SaveMode::ReplaceOriginal { original_path } => {
            if !original_path.is_file() {
                return Err(SafeSaveError::io_error(
                    "Original PDF no longer exists at its source path; use Save as Copy instead.",
                ));
            }
            (original_path.clone(), true)
        }
    };

    let parent_dir = target_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| SafeSaveError::io_error("Invalid destination folder."))?;

    if !parent_dir.exists() {
        fs::create_dir_all(parent_dir).map_err(|e| {
            SafeSaveError::io_error(format!(
                "Failed to create destination folder {:?}: {e}",
                parent_dir
            ))
        })?;
    }

    let stem = target_path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "output".to_string());
    let tmp_path = parent_dir.join(format!(".{stem}.{}.tmp", Uuid::new_v4().simple()));

    // Write and flush staging file on the same volume
    {
        let mut tmp_file = fs::File::create(&tmp_path).map_err(|e| {
            SafeSaveError::io_error(format!(
                "Failed to create staging file in {:?}: {e}",
                parent_dir
            ))
        })?;
        if let Err(e) = tmp_file
            .write_all(pdf_bytes)
            .and_then(|_| tmp_file.sync_all())
        {
            let _ = fs::remove_file(&tmp_path);
            return Err(SafeSaveError::io_error(format!(
                "Failed writing output PDF bytes to disk: {e}"
            )));
        }
    }

    // Verify output PDF integrity via PDFium before touching the target path
    let verify_res = pdf_engine.with_pdfium(|pdfium| {
        let doc = pdfium
            .load_pdf_from_file(&tmp_path, verify_password)
            .map_err(|e| crate::pdf::common::friendly_pdfium_error(&e))?;
        let actual_pages = u32::from(doc.pages().len());
        if actual_pages != expected_pages {
            return Err(format!(
                "Output PDF page count mismatch (expected {expected_pages}, got {actual_pages})."
            ));
        }
        let first_page = doc
            .pages()
            .get(0)
            .map_err(|e| format!("Output PDF page 1 failed to load: {e}"))?;
        if first_page.width().value <= 0.0 || first_page.height().value <= 0.0 {
            return Err("Output PDF page 1 has invalid dimensions.".to_string());
        }
        Ok(actual_pages)
    });

    if let Err(verify_err) = verify_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(SafeSaveError::verify_failed(verify_err));
    }

    // Check Windows file lock and move existing file to the Recycle Bin when replacing
    let mut moved_to_recycle_bin = false;
    if target_path.exists() {
        if let Err(lock_err) = check_file_not_locked(&target_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(lock_err);
        }

        if let Err(trash_err) = trash::delete(&target_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(SafeSaveError::io_error(format!(
                "Could not back up previous file to Windows Recycle Bin: {trash_err}"
            )));
        }
        moved_to_recycle_bin = true;
    }

    // Atomically move verified staging file into the final target path (with brief retry for transient AV locks)
    let mut rename_res = fs::rename(&tmp_path, &target_path);
    for _ in 0..3 {
        if rename_res.is_ok() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(80));
        rename_res = fs::rename(&tmp_path, &target_path);
    }
    if let Err(rename_err) = rename_res {
        return Err(SafeSaveError::io_error(format!(
            "Failed finalizing output file ({rename_err}). Your verified output is safely preserved at: {}",
            tmp_path.to_string_lossy()
        )));
    }

    let final_size = fs::metadata(&target_path)
        .map(|m| m.len())
        .unwrap_or(pdf_bytes.len() as u64);

    Ok(SafeSaveOutcome {
        saved_path: normalize_path_str(&target_path),
        page_count: expected_pages,
        file_size_bytes: final_size,
        replaced_original_to_recycle_bin: is_replace_original && moved_to_recycle_bin,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use pdfium_render::prelude::*;

    fn make_valid_pdf_bytes(engine: &PdfEngine, pages: usize) -> Vec<u8> {
        engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                for _ in 0..pages {
                    doc.pages_mut()
                        .create_page_at_end(PdfPagePaperSize::a4())
                        .map_err(|e| e.to_string())?;
                }
                doc.save_to_bytes().map_err(|e| e.to_string())
            })
            .expect("generate pdf bytes")
    }

    #[test]
    fn rejects_corrupt_bytes_and_detects_locked_windows_file_without_corruption() {
        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");

        let orig_path = tmp.path().join("contract.pdf");
        let orig_bytes = make_valid_pdf_bytes(&engine, 1);
        fs::write(&orig_path, &orig_bytes).expect("write orig");

        // 1. Corrupt output bytes must fail verification and leave original untouched
        let bad_res = commit_pdf_bytes_safely(
            b"%PDF-1.7 broken truncated garbage",
            1,
            SaveMode::ReplaceOriginal {
                original_path: orig_path.clone(),
            },
            &engine,
        );
        assert!(bad_res.is_err());
        assert_eq!(bad_res.unwrap_err().code, "VERIFY_FAILED");
        assert_eq!(fs::read(&orig_path).unwrap(), orig_bytes);

        // 2. Simulate contract.pdf held open by another process on Windows
        let new_bytes = make_valid_pdf_bytes(&engine, 2);
        {
            let _reader_handle = fs::File::open(&orig_path).expect("hold open read handle");
            let locked_res = commit_pdf_bytes_safely(
                &new_bytes,
                2,
                SaveMode::ReplaceOriginal {
                    original_path: orig_path.clone(),
                },
                &engine,
            );
            assert!(locked_res.is_err());
            assert_eq!(locked_res.unwrap_err().code, "TARGET_LOCKED");
            // Original 1-page PDF is still 100% intact!
            assert_eq!(fs::read(&orig_path).unwrap(), orig_bytes);
        }

        // 3. Collision-free copy path suggestion
        let suggested1 = suggest_non_colliding_copy_path(&orig_path, "_edited");
        assert!(suggested1.ends_with("contract_edited.pdf"));

        let copy_outcome = commit_pdf_bytes_safely(
            &new_bytes,
            2,
            SaveMode::SaveAsCopy {
                destination_path: suggested1.clone(),
            },
            &engine,
        )
        .expect("save as copy");
        assert_eq!(copy_outcome.page_count, 2);

        let suggested2 = suggest_non_colliding_copy_path(&orig_path, "_edited");
        assert!(suggested2.ends_with("contract_edited (2).pdf"));

        // 4. Dotted filenames without `.pdf` must append `.pdf` instead of clobbering `.v2`
        let dotted_dest = tmp.path().join("report.v2");
        let dotted_outcome = commit_pdf_bytes_safely(
            &new_bytes,
            2,
            SaveMode::SaveAsCopy {
                destination_path: dotted_dest,
            },
            &engine,
        )
        .expect("save dotted stem");
        assert!(
            dotted_outcome.saved_path.ends_with("report.v2.pdf"),
            "Expected report.v2.pdf, got {}",
            dotted_outcome.saved_path
        );
    }
}
