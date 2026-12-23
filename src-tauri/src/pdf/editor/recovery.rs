//! Crash-recovery draft persistence (`%LOCALAPPDATA%\LocalPDF\recovery\`).

use crate::index::db::{compute_file_fingerprint, normalize_path_str};
use crate::pdf::editor::{atomic_write_file, is_pdf_file_encrypted, unix_now_secs};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryDraftEnvelope {
    pub source_path: String,
    pub file_fingerprint: String,
    pub saved_at_unix: i64,
    pub draft_json: String,
}

fn recovery_file_for_path(recovery_dir: &Path, source_path: &Path) -> PathBuf {
    let norm = normalize_path_str(source_path).to_ascii_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(norm.as_bytes());
    let digest = hasher.finalize();
    let hex: String = digest.iter().take(16).map(|b| format!("{b:02x}")).collect();
    recovery_dir.join(format!("draft_{hex}.json"))
}

pub fn save_editor_recovery_draft(
    recovery_dir: &Path,
    source_path: &Path,
    is_encrypted: bool,
    draft_json: &str,
) -> Result<(), String> {
    // Skip disk recovery drafts for encrypted PDFs (verified server-side as well as client-side)
    if is_encrypted || !source_path.is_file() || is_pdf_file_encrypted(source_path) {
        return Ok(());
    }
    fs::create_dir_all(recovery_dir)
        .map_err(|e| format!("Failed creating recovery folder: {e}"))?;

    let fp = compute_file_fingerprint(source_path)?;
    let env = RecoveryDraftEnvelope {
        source_path: normalize_path_str(source_path),
        file_fingerprint: fp,
        saved_at_unix: unix_now_secs(),
        draft_json: draft_json.to_string(),
    };
    let serialized = serde_json::to_string(&env)
        .map_err(|e| format!("Failed serializing recovery draft: {e}"))?;

    let target = recovery_file_for_path(recovery_dir, source_path);
    atomic_write_file(&target, serialized.as_bytes())
        .map_err(|e| format!("Failed saving recovery draft: {e}"))?;
    Ok(())
}

/// Removes orphaned or expired crash-recovery drafts (and leftover `.tmp` files) on startup.
pub fn prune_stale_recovery_drafts(recovery_dir: &Path, max_age_secs: i64) {
    let Ok(entries) = fs::read_dir(recovery_dir) else {
        return;
    };
    let now = unix_now_secs();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        if name.ends_with(".tmp") {
            let _ = fs::remove_file(&path);
            continue;
        }
        if !name.ends_with(".json") {
            continue;
        }
        let should_delete = match fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<RecoveryDraftEnvelope>(&raw).ok())
        {
            None => true,
            Some(env) => {
                let expired = now.saturating_sub(env.saved_at_unix) > max_age_secs;
                let missing_source = !Path::new(&env.source_path).is_file();
                expired || missing_source
            }
        };
        if should_delete {
            let _ = fs::remove_file(&path);
        }
    }
}

pub fn load_editor_recovery_draft(
    recovery_dir: &Path,
    source_path: &Path,
) -> Option<RecoveryDraftEnvelope> {
    if !source_path.is_file() {
        return None;
    }
    let target = recovery_file_for_path(recovery_dir, source_path);
    let raw = fs::read_to_string(&target).ok()?;
    let env: RecoveryDraftEnvelope = serde_json::from_str(&raw).ok()?;
    let current_fp = compute_file_fingerprint(source_path).ok()?;

    if env.file_fingerprint == current_fp {
        Some(env)
    } else {
        // Source file changed on disk since draft was recorded -> discard stale draft
        let _ = fs::remove_file(&target);
        None
    }
}

pub fn clear_editor_recovery_draft(recovery_dir: &Path, source_path: &Path) {
    let target = recovery_file_for_path(recovery_dir, source_path);
    let _ = fs::remove_file(target);
}
