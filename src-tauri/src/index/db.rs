use crate::pdf::rtl_shaping::{
    is_search_ignored_char, normalize_for_search, normalize_indexed_chars_for_search,
    visual_reversed_arabic_queries,
};
use crate::settings::strip_win_verbatim_prefix;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedPdfRecord {
    pub id: i64,
    pub path: String,
    pub parent_dir: String,
    pub file_name: String,
    pub file_size: u64,
    pub mtime_secs: i64,
    pub page_count: Option<u32>,
    pub title: Option<String>,
    pub author: Option<String>,
    pub is_encrypted: bool,
    pub has_text_layer: bool,
    pub is_valid: bool,
    pub is_favorite: bool,
    pub last_opened_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySearchHit {
    pub file: IndexedPdfRecord,
    /// 1-based page number if matched inside PDF text; `None` if matched on filename/metadata.
    pub matched_page: Option<u32>,
    /// Safe text snippet with `\u{00AB}` (`«`) and `\u{00BB}` (`»`) markers around matched terms.
    pub snippet: String,
}

#[derive(Debug, Clone)]
pub struct ExtractedPdfIndexData {
    pub path: String,
    pub parent_dir: String,
    pub file_name: String,
    pub file_size: u64,
    pub mtime_secs: i64,
    pub fingerprint: String,
    pub page_count: Option<u32>,
    pub title: Option<String>,
    pub author: Option<String>,
    pub is_encrypted: bool,
    pub is_valid: bool,
    /// `(1-based page_number, extracted_text)` — MUST be empty when `is_encrypted == true`.
    pub page_texts: Vec<(u32, String)>,
}

pub struct LibraryDb {
    conn: Mutex<Connection>,
    read_conn: Mutex<Connection>,
}

impl LibraryDb {
    pub fn open(db_path: &Path) -> Result<Self, String> {
        let conn = Connection::open(db_path)
            .map_err(|e| format!("Failed to open SQLite index {:?}: {e}", db_path))?;

        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            PRAGMA busy_timeout = 3000;

            CREATE TABLE IF NOT EXISTS files (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                path TEXT NOT NULL UNIQUE COLLATE NOCASE,
                parent_dir TEXT NOT NULL COLLATE NOCASE,
                file_name TEXT NOT NULL COLLATE NOCASE,
                file_size INTEGER NOT NULL,
                mtime_secs INTEGER NOT NULL,
                fingerprint TEXT NOT NULL,
                page_count INTEGER,
                title TEXT,
                author TEXT,
                is_encrypted INTEGER NOT NULL DEFAULT 0,
                has_text_layer INTEGER NOT NULL DEFAULT 0,
                is_valid INTEGER NOT NULL DEFAULT 1,
                is_favorite INTEGER NOT NULL DEFAULT 0,
                last_opened_at INTEGER
            );

            CREATE INDEX IF NOT EXISTS idx_files_parent ON files(parent_dir);
            CREATE INDEX IF NOT EXISTS idx_files_fingerprint ON files(fingerprint, file_size);
            CREATE INDEX IF NOT EXISTS idx_files_favorite ON files(is_favorite);
            CREATE INDEX IF NOT EXISTS idx_files_recent ON files(last_opened_at DESC);
            ",
        )
        .map_err(|e| format!("Failed to initialize SQLite schema: {e}"))?;

        let user_version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap_or(0);
        if user_version < 3 {
            // Ensure v2/v3 FTS5 schema (`body_norm`) exists, immediately backfill metadata rows
            // so Recents/Favorites/Linked filenames are searchable right away, and mark all
            // tracked files stale (`mtime_secs = -1`) so the startup worker re-indexes full page text.
            conn.execute_batch(
                "
                DROP TABLE IF EXISTS pages_fts;
                UPDATE files SET mtime_secs = -1;
                CREATE VIRTUAL TABLE pages_fts USING fts5(
                    file_id UNINDEXED,
                    page_number UNINDEXED,
                    file_name,
                    title,
                    author,
                    body_text,
                    body_norm,
                    tokenize = 'unicode61 remove_diacritics 2'
                );
                ",
            )
            .map_err(|e| format!("Failed to migrate SQLite FTS5 schema to v3: {e}"))?;

            // Immediately populate metadata FTS rows (page_number = 0) for all existing files
            // so Recents and Favorites remain searchable by filename/title/author before the
            // background page-text re-index finishes.
            let existing_meta: Vec<(i64, String, Option<String>, Option<String>)> = {
                let mut stmt = conn
                    .prepare("SELECT id, file_name, title, author FROM files")
                    .map_err(|e| format!("Failed reading files during migration: {e}"))?;
                let rows = stmt
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                    .map_err(|e| format!("Failed mapping files during migration: {e}"))?;
                rows.flatten().collect()
            };
            {
                let mut ins = conn
                    .prepare(
                        "INSERT INTO pages_fts (file_id, page_number, file_name, title, author, body_text, body_norm)
                         VALUES (?1, 0, ?2, ?3, ?4, '', '')",
                    )
                    .map_err(|e| format!("Failed preparing metadata backfill: {e}"))?;
                for (id, file_name, title, author) in existing_meta {
                    let nf = normalize_for_search(&file_name, true);
                    let nt = normalize_for_search(title.as_deref().unwrap_or(""), true);
                    let na = normalize_for_search(author.as_deref().unwrap_or(""), true);
                    let _ = ins.execute(params![id, nf, nt, na]);
                }
            }
            conn.execute_batch("PRAGMA user_version = 3;")
                .map_err(|e| format!("Failed setting SQLite user_version = 3: {e}"))?;
        } else {
            conn.execute_batch(
                "
                CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
                    file_id UNINDEXED,
                    page_number UNINDEXED,
                    file_name,
                    title,
                    author,
                    body_text,
                    body_norm,
                    tokenize = 'unicode61 remove_diacritics 2'
                );
                ",
            )
            .map_err(|e| format!("Failed to initialize SQLite FTS5 table: {e}"))?;
        }

        let read_conn = Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| format!("Failed to open read-only SQLite connection: {e}"))?;
        let _ = read_conn.execute_batch("PRAGMA query_only = ON; PRAGMA busy_timeout = 3000;");

        Ok(Self {
            conn: Mutex::new(conn),
            read_conn: Mutex::new(read_conn),
        })
    }

    /// Checks whether `path` is already indexed with matching `file_size` and `mtime_secs`.
    pub fn is_up_to_date(&self, path: &str, file_size: u64, mtime_secs: i64) -> bool {
        let guard = self.read_conn.lock().unwrap_or_else(|e| e.into_inner());
        let existing: Option<(i64, i64)> = guard
            .query_row(
                "SELECT file_size, mtime_secs FROM files WHERE path = ?1",
                params![path],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .unwrap_or(None);

        matches!(existing, Some((sz, mt)) if sz == file_size as i64 && mt == mtime_secs)
    }

    /// Inserts or updates a PDF record and its FTS5 rows.
    /// Automatically detects external renames/moves by matching `(file_size, fingerprint)`
    /// against stale paths that no longer exist on disk, preserving Favorites & Recents.
    pub fn upsert_indexed_pdf(&self, mut data: ExtractedPdfIndexData) -> Result<i64, String> {
        // Hard privacy safeguard: never persist body text for encrypted PDFs.
        if data.is_encrypted {
            data.page_texts.clear();
        }

        let has_text_layer = data
            .page_texts
            .iter()
            .any(|(_, txt)| !txt.trim().is_empty());

        let mut guard = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let tx = guard
            .transaction()
            .map_err(|e| format!("Failed to start DB transaction: {e}"))?;

        // 1. Check if this exact path already exists.
        let existing_id: Option<i64> = tx
            .query_row(
                "SELECT id FROM files WHERE path = ?1",
                params![data.path],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("Query existing path failed: {e}"))?;

        let file_id = if let Some(id) = existing_id {
            tx.execute(
                "UPDATE files SET
                    parent_dir = ?1,
                    file_name = ?2,
                    file_size = ?3,
                    mtime_secs = ?4,
                    fingerprint = ?5,
                    page_count = ?6,
                    title = ?7,
                    author = ?8,
                    is_encrypted = ?9,
                    has_text_layer = ?10,
                    is_valid = ?11
                 WHERE id = ?12",
                params![
                    data.parent_dir,
                    data.file_name,
                    data.file_size as i64,
                    data.mtime_secs,
                    data.fingerprint,
                    data.page_count,
                    data.title,
                    data.author,
                    i32::from(data.is_encrypted),
                    i32::from(has_text_layer),
                    i32::from(data.is_valid),
                    id,
                ],
            )
            .map_err(|e| format!("Update file record failed: {e}"))?;
            id
        } else {
            // 2. Check if a moved/renamed file with same fingerprint & size lost its old path.
            let moved_candidate: Option<(i64, String)> = {
                let mut stmt = tx
                    .prepare(
                        "SELECT id, path FROM files
                         WHERE fingerprint = ?1 AND file_size = ?2",
                    )
                    .map_err(|e| format!("Prepare move check failed: {e}"))?;
                let rows = stmt
                    .query_map(
                        params![data.fingerprint, data.file_size as i64],
                        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
                    )
                    .map_err(|e| format!("Move candidate query failed: {e}"))?;

                let mut stale_match = None;
                for item in rows.flatten() {
                    if !Path::new(&item.1).exists() {
                        stale_match = Some(item);
                        break;
                    }
                }
                stale_match
            };

            if let Some((moved_id, _old_path)) = moved_candidate {
                tx.execute(
                    "UPDATE files SET
                        path = ?1,
                        parent_dir = ?2,
                        file_name = ?3,
                        mtime_secs = ?4,
                        page_count = ?5,
                        title = ?6,
                        author = ?7,
                        is_encrypted = ?8,
                        has_text_layer = ?9,
                        is_valid = ?10
                     WHERE id = ?11",
                    params![
                        data.path,
                        data.parent_dir,
                        data.file_name,
                        data.mtime_secs,
                        data.page_count,
                        data.title,
                        data.author,
                        i32::from(data.is_encrypted),
                        i32::from(has_text_layer),
                        i32::from(data.is_valid),
                        moved_id,
                    ],
                )
                .map_err(|e| format!("Migrate moved file record failed: {e}"))?;
                moved_id
            } else {
                tx.execute(
                    "INSERT INTO files (
                        path, parent_dir, file_name, file_size, mtime_secs, fingerprint,
                        page_count, title, author, is_encrypted, has_text_layer, is_valid
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                    params![
                        data.path,
                        data.parent_dir,
                        data.file_name,
                        data.file_size as i64,
                        data.mtime_secs,
                        data.fingerprint,
                        data.page_count,
                        data.title,
                        data.author,
                        i32::from(data.is_encrypted),
                        i32::from(has_text_layer),
                        i32::from(data.is_valid),
                    ],
                )
                .map_err(|e| format!("Insert file record failed: {e}"))?;
                tx.last_insert_rowid()
            }
        };

        // 3. Rebuild FTS5 entries for this file_id.
        tx.execute("DELETE FROM pages_fts WHERE file_id = ?1", params![file_id])
            .map_err(|e| format!("Clear old FTS rows failed: {e}"))?;

        let title_str = data.title.as_deref().unwrap_or("");
        let author_str = data.author.as_deref().unwrap_or("");
        let norm_file_name = normalize_for_search(&data.file_name, true);
        let norm_title = normalize_for_search(title_str, true);
        let norm_author = normalize_for_search(author_str, true);

        // Metadata row (page_number = 0) ensures filename/title/author searches always match
        // even on scanned, empty, or password-protected PDFs.
        tx.execute(
            "INSERT INTO pages_fts (file_id, page_number, file_name, title, author, body_text, body_norm)
             VALUES (?1, 0, ?2, ?3, ?4, '', '')",
            params![file_id, norm_file_name, norm_title, norm_author],
        )
        .map_err(|e| format!("Insert metadata FTS row failed: {e}"))?;

        if !data.is_encrypted {
            let mut fts_stmt = tx
                .prepare(
                    "INSERT INTO pages_fts (file_id, page_number, file_name, title, author, body_text, body_norm)
                     VALUES (?1, ?2, '', '', '', ?3, ?4)",
                )
                .map_err(|e| format!("Prepare page FTS insert failed: {e}"))?;

            for (page_num, text) in &data.page_texts {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    let norm_body = normalize_for_search(trimmed, true);
                    fts_stmt
                        .execute(params![file_id, *page_num, trimmed, norm_body])
                        .map_err(|e| format!("Insert page FTS row failed: {e}"))?;
                }
            }
        }

        tx.commit()
            .map_err(|e| format!("Commit index transaction failed: {e}"))?;

        Ok(file_id)
    }

    /// Removes indexed entries whose files no longer exist on disk (keeping Favorites/Recents
    /// only if they still exist on disk).
    pub fn prune_missing_files(&self) -> Result<usize, String> {
        let candidates: Vec<(i64, String)> = {
            let guard = self.read_conn.lock().unwrap_or_else(|e| e.into_inner());
            let mut stmt = guard
                .prepare("SELECT id, path FROM files")
                .map_err(|e| format!("Prepare prune scan failed: {e}"))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(|e| format!("Prune query failed: {e}"))?;
            rows.flatten().collect()
        };

        // Run filesystem stat checks outside the DB write mutex so UI DB writes never stall.
        let missing_ids: Vec<i64> = candidates
            .into_iter()
            .filter(|(_, p)| !Path::new(p).is_file())
            .map(|(id, _)| id)
            .collect();

        if missing_ids.is_empty() {
            return Ok(0);
        }

        let mut guard = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let tx = guard
            .transaction()
            .map_err(|e| format!("Start prune tx failed: {e}"))?;
        for id in &missing_ids {
            let _ = tx.execute("DELETE FROM pages_fts WHERE file_id = ?1", params![id]);
            let _ = tx.execute("DELETE FROM files WHERE id = ?1", params![id]);
        }
        tx.commit()
            .map_err(|e| format!("Commit prune tx failed: {e}"))?;

        Ok(missing_ids.len())
    }

    pub fn remove_by_path_prefix(&self, path_or_dir: &str) -> Result<(), String> {
        let canonical = normalize_path_str(Path::new(path_or_dir));
        let normalized = canonical.trim_end_matches(['\\', '/']);
        let escaped = escape_sqlite_like(normalized);
        let like_pattern = format!("{escaped}\\\\%");
        let mut guard = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let ids: Vec<i64> = {
            let mut stmt = guard
                .prepare("SELECT id FROM files WHERE path = ?1 OR path LIKE ?2 ESCAPE '\\'")
                .map_err(|e| format!("Prepare remove query failed: {e}"))?;
            let rows = stmt
                .query_map(params![normalized, like_pattern], |r| r.get(0))
                .map_err(|e| format!("Execute remove query failed: {e}"))?;
            rows.flatten().collect()
        };

        if ids.is_empty() {
            return Ok(());
        }

        let tx = guard
            .transaction()
            .map_err(|e| format!("Start remove tx failed: {e}"))?;
        for id in ids {
            let _ = tx.execute("DELETE FROM pages_fts WHERE file_id = ?1", params![id]);
            let _ = tx.execute("DELETE FROM files WHERE id = ?1", params![id]);
        }
        tx.commit()
            .map_err(|e| format!("Commit remove tx failed: {e}"))?;
        Ok(())
    }

    pub fn update_path_after_rename_or_move(
        &self,
        old_path: &str,
        new_path: &Path,
    ) -> Result<(), String> {
        let new_norm = normalize_path_str(new_path);
        let new_parent = new_path
            .parent()
            .map(normalize_path_str)
            .unwrap_or_default();
        let new_name = new_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| new_norm.clone());

        let mut guard = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let tx = guard
            .transaction()
            .map_err(|e| format!("Rename DB tx failed: {e}"))?;

        let existing_id: Option<i64> = tx
            .query_row(
                "SELECT id FROM files WHERE path = ?1",
                params![old_path],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("Lookup old path failed: {e}"))?;

        if let Some(id) = existing_id {
            // Remove any stale orphan row at the destination path so UNIQUE(path) never fails.
            if new_norm != old_path {
                if let Ok(Some(conflict_id)) = tx
                    .query_row(
                        "SELECT id FROM files WHERE path = ?1 AND id != ?2",
                        params![new_norm, id],
                        |r| r.get::<_, i64>(0),
                    )
                    .optional()
                {
                    let _ = tx.execute("DELETE FROM pages_fts WHERE file_id = ?1", params![conflict_id]);
                    let _ = tx.execute("DELETE FROM files WHERE id = ?1", params![conflict_id]);
                }
            }
            tx.execute(
                "UPDATE files SET path = ?1, parent_dir = ?2, file_name = ?3 WHERE id = ?4",
                params![new_norm, new_parent, new_name, id],
            )
            .map_err(|e| format!("Update renamed path failed: {e}"))?;
            tx.execute(
                "UPDATE pages_fts SET file_name = ?1 WHERE file_id = ?2 AND page_number = 0",
                params![normalize_for_search(&new_name, true), id],
            )
            .map_err(|e| format!("Update FTS filename failed: {e}"))?;
        }

        tx.commit()
            .map_err(|e| format!("Commit rename DB tx failed: {e}"))?;
        Ok(())
    }

    /// Rewrites paths for all indexed PDFs inside a renamed folder so Favorites, Recents, and
    /// full-text entries are preserved seamlessly across subfolder renames.
    pub fn update_paths_after_folder_rename(
        &self,
        old_dir: &str,
        new_dir: &Path,
    ) -> Result<(), String> {
        let old_trimmed = old_dir.trim_end_matches(['\\', '/']);
        let new_trimmed = normalize_path_str(new_dir);
        let new_trimmed = new_trimmed.trim_end_matches(['\\', '/']);
        if old_trimmed.is_empty() || old_trimmed == new_trimmed {
            return Ok(());
        }

        let escaped = escape_sqlite_like(old_trimmed);
        let like_pattern = format!("{escaped}\\\\%");
        let old_prefix = format!("{old_trimmed}\\");

        let mut guard = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let rows: Vec<(i64, String)> = {
            let mut stmt = guard
                .prepare("SELECT id, path FROM files WHERE path LIKE ?1 ESCAPE '\\'")
                .map_err(|e| format!("Prepare folder rename query failed: {e}"))?;
            let mapped = stmt
                .query_map(params![like_pattern], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(|e| format!("Execute folder rename query failed: {e}"))?;
            mapped.flatten().collect()
        };

        if rows.is_empty() {
            return Ok(());
        }

        let tx = guard
            .transaction()
            .map_err(|e| format!("Start folder rename tx failed: {e}"))?;

        for (id, old_file_path) in rows {
            if !old_file_path
                .get(..old_prefix.len())
                .is_some_and(|p| p.eq_ignore_ascii_case(&old_prefix))
            {
                continue;
            }
            let suffix = &old_file_path[old_prefix.len()..];
            let new_file_path = format!("{new_trimmed}\\{suffix}");
            let new_parent = Path::new(&new_file_path)
                .parent()
                .map(normalize_path_str)
                .unwrap_or_default();

            if let Ok(Some(conflict_id)) = tx
                .query_row(
                    "SELECT id FROM files WHERE path = ?1 AND id != ?2",
                    params![new_file_path, id],
                    |r| r.get::<_, i64>(0),
                )
                .optional()
            {
                let _ = tx.execute("DELETE FROM pages_fts WHERE file_id = ?1", params![conflict_id]);
                let _ = tx.execute("DELETE FROM files WHERE id = ?1", params![conflict_id]);
            }

            let _ = tx.execute(
                "UPDATE files SET path = ?1, parent_dir = ?2 WHERE id = ?3",
                params![new_file_path, new_parent, id],
            );
        }

        tx.commit()
            .map_err(|e| format!("Commit folder rename tx failed: {e}"))?;
        Ok(())
    }

    pub fn toggle_favorite(&self, path: &str) -> Result<bool, String> {
        let guard = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let current: Option<(i64, i32)> = guard
            .query_row(
                "SELECT id, is_favorite FROM files WHERE path = ?1",
                params![path],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| format!("Query favorite failed: {e}"))?;

        if let Some((id, fav)) = current {
            let next = if fav == 0 { 1 } else { 0 };
            guard
                .execute(
                    "UPDATE files SET is_favorite = ?1 WHERE id = ?2",
                    params![next, id],
                )
                .map_err(|e| format!("Toggle favorite update failed: {e}"))?;
            Ok(next == 1)
        } else {
            Err("PDF is not indexed yet.".to_string())
        }
    }

    pub fn record_opened(&self, path: &Path) -> Result<(), String> {
        if !path.is_file() {
            return Ok(());
        }
        let norm = normalize_path_str(path);
        let now = unix_now_secs();
        let guard = self.conn.lock().unwrap_or_else(|e| e.into_inner());

        let updated = guard
            .execute(
                "UPDATE files SET last_opened_at = ?1 WHERE path = ?2",
                params![now, norm],
            )
            .map_err(|e| format!("Update last_opened_at failed: {e}"))?;

        if updated == 0 {
            // File was opened outside linked folders (e.g. via Ctrl+O or Explorer "Open With").
            // Insert lightweight metadata + FTS row with `mtime_secs = -1` so filename search works
            // immediately while the background indexer still populates full Page Text.
            let (size, _) = file_size_and_mtime(path);
            let fp = compute_file_fingerprint(path).unwrap_or_default();
            let parent = path.parent().map(normalize_path_str).unwrap_or_default();
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| norm.clone());

            guard
                .execute(
                    "INSERT INTO files (
                        path, parent_dir, file_name, file_size, mtime_secs, fingerprint,
                        is_encrypted, has_text_layer, is_valid, last_opened_at
                     ) VALUES (?1, ?2, ?3, ?4, -1, ?5, 0, 0, 1, ?6)",
                    params![norm, parent, name, size as i64, fp, now],
                )
                .map_err(|e| format!("Insert recent external PDF failed: {e}"))?;
            let file_id = guard.last_insert_rowid();
            let _ = guard.execute(
                "INSERT INTO pages_fts (file_id, page_number, file_name, title, author, body_text, body_norm)
                 VALUES (?1, 0, ?2, '', '', '', '')",
                params![file_id, normalize_for_search(&name, true)],
            );
        }
        Ok(())
    }

    /// Returns all existing file paths tracked in Recents or Favorites so startup scans
    /// can refresh their search index even when they live outside Linked Folders.
    pub fn list_tracked_paths(&self) -> Vec<String> {
        let guard = self.read_conn.lock().unwrap_or_else(|e| e.into_inner());
        let Ok(mut stmt) = guard.prepare(
            "SELECT path FROM files WHERE last_opened_at IS NOT NULL OR is_favorite = 1",
        ) else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) else {
            return Vec::new();
        };
        rows.flatten().collect()
    }

    /// Removes indexed entries that are neither in Recents nor Favorites and no longer reside
    /// inside any currently linked folder, preventing ghost search hits after unlinking a folder
    /// or removing items from Recents.
    pub fn prune_untracked_outside_folders(
        &self,
        linked_folders: &[String],
    ) -> Result<usize, String> {
        let norm_roots: Vec<String> = linked_folders
            .iter()
            .map(|f| normalize_path_str(Path::new(f)).to_lowercase())
            .collect();

        let mut guard = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let candidates: Vec<(i64, String)> = {
            let mut stmt = guard
                .prepare("SELECT id, path FROM files WHERE is_favorite = 0 AND last_opened_at IS NULL")
                .map_err(|e| format!("Prepare untracked prune failed: {e}"))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(|e| format!("Query untracked prune failed: {e}"))?;
            rows.flatten().collect()
        };

        let stale_ids: Vec<i64> = candidates
            .into_iter()
            .filter(|(_, path)| {
                let lower = path.to_lowercase();
                !norm_roots.iter().any(|root| {
                    if lower == *root {
                        return true;
                    }
                    let prefix = if root.ends_with('\\') || root.ends_with('/') {
                        root.clone()
                    } else {
                        format!("{root}\\")
                    };
                    lower.starts_with(&prefix)
                })
            })
            .map(|(id, _)| id)
            .collect();

        if stale_ids.is_empty() {
            return Ok(0);
        }

        let tx = guard
            .transaction()
            .map_err(|e| format!("Start untracked prune tx failed: {e}"))?;
        for id in &stale_ids {
            let _ = tx.execute("DELETE FROM pages_fts WHERE file_id = ?1", params![id]);
            let _ = tx.execute("DELETE FROM files WHERE id = ?1", params![id]);
        }
        tx.commit()
            .map_err(|e| format!("Commit untracked prune tx failed: {e}"))?;

        Ok(stale_ids.len())
    }

    pub fn list_files_in_dir(&self, dir_path: &str) -> Result<Vec<IndexedPdfRecord>, String> {
        let norm_dir = normalize_path_str(Path::new(dir_path));
        let candidates: Vec<IndexedPdfRecord> = {
            let guard = self.read_conn.lock().unwrap_or_else(|e| e.into_inner());
            let mut stmt = guard
                .prepare(
                    "SELECT id, path, parent_dir, file_name, file_size, mtime_secs,
                            page_count, title, author, is_encrypted, has_text_layer,
                            is_valid, is_favorite, last_opened_at
                     FROM files
                     WHERE parent_dir = ?1
                     ORDER BY file_name COLLATE NOCASE ASC",
                )
                .map_err(|e| format!("Prepare list_files_in_dir failed: {e}"))?;

            let rows = stmt
                .query_map(params![norm_dir], map_file_row)
                .map_err(|e| format!("Query list_files_in_dir failed: {e}"))?;
            rows.flatten().collect()
        };

        Ok(candidates
            .into_iter()
            .filter(|rec| Path::new(&rec.path).is_file())
            .collect())
    }

    /// Removes one or more files from the Recents history without touching files on disk
    /// or changing their Favorite status.
    pub fn remove_from_recents(&self, paths: &[String]) -> Result<(), String> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut guard = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let tx = guard
            .transaction()
            .map_err(|e| format!("Begin remove_from_recents tx failed: {e}"))?;
        for raw in paths {
            let norm = normalize_path_str(Path::new(raw));
            tx.execute(
                "UPDATE files SET last_opened_at = NULL WHERE path = ?1 OR path = ?2",
                params![raw, norm],
            )
            .map_err(|e| format!("Clear last_opened_at failed: {e}"))?;
        }
        tx.commit()
            .map_err(|e| format!("Commit remove_from_recents tx failed: {e}"))?;
        Ok(())
    }

    /// Clears all entries from the Recents history without deleting any files on disk.
    pub fn clear_all_recents(&self) -> Result<(), String> {
        let guard = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .execute(
                "UPDATE files SET last_opened_at = NULL WHERE last_opened_at IS NOT NULL",
                [],
            )
            .map_err(|e| format!("Clear all recents failed: {e}"))?;
        Ok(())
    }

    pub fn list_favorites(&self) -> Result<Vec<IndexedPdfRecord>, String> {
        let candidates: Vec<IndexedPdfRecord> = {
            let guard = self.read_conn.lock().unwrap_or_else(|e| e.into_inner());
            let mut stmt = guard
                .prepare(
                    "SELECT id, path, parent_dir, file_name, file_size, mtime_secs,
                            page_count, title, author, is_encrypted, has_text_layer,
                            is_valid, is_favorite, last_opened_at
                     FROM files
                     WHERE is_favorite = 1
                     ORDER BY file_name COLLATE NOCASE ASC",
                )
                .map_err(|e| format!("Prepare list_favorites failed: {e}"))?;

            let rows = stmt
                .query_map([], map_file_row)
                .map_err(|e| format!("Query list_favorites failed: {e}"))?;
            rows.flatten().collect()
        };

        Ok(candidates
            .into_iter()
            .filter(|rec| Path::new(&rec.path).is_file())
            .collect())
    }

    pub fn list_recents(&self, limit: usize) -> Result<Vec<IndexedPdfRecord>, String> {
        let candidates: Vec<IndexedPdfRecord> = {
            let guard = self.read_conn.lock().unwrap_or_else(|e| e.into_inner());
            let mut stmt = guard
                .prepare(
                    "SELECT id, path, parent_dir, file_name, file_size, mtime_secs,
                            page_count, title, author, is_encrypted, has_text_layer,
                            is_valid, is_favorite, last_opened_at
                     FROM files
                     WHERE last_opened_at IS NOT NULL
                     ORDER BY last_opened_at DESC
                     LIMIT ?1",
                )
                .map_err(|e| format!("Prepare list_recents failed: {e}"))?;

            let rows = stmt
                .query_map(params![limit as i64], map_file_row)
                .map_err(|e| format!("Query list_recents failed: {e}"))?;
            rows.flatten().collect()
        };

        Ok(candidates
            .into_iter()
            .filter(|rec| Path::new(&rec.path).is_file())
            .collect())
    }

    /// Instant full-text + filename/metadata search across indexed linked folders.
    pub fn search(&self, raw_query: &str, limit: usize) -> Result<Vec<LibrarySearchHit>, String> {
        let norm_query = normalize_for_search(raw_query, true);
        if norm_query.is_empty() {
            return Ok(Vec::new());
        }
        let rev_queries = visual_reversed_arabic_queries(&norm_query);
        let fts_expr = build_safe_fts5_query(&norm_query);

        let mut hits = Vec::new();
        let mut seen_file_page = std::collections::HashSet::new();

        // Pass 1: BM25-ranked FTS5 match across normalized metadata + page text.
        if let Some(expr) = fts_expr {
            let raw_items: Vec<(IndexedPdfRecord, i64, String, String)> = {
                let guard = self.read_conn.lock().unwrap_or_else(|e| e.into_inner());
                let mut stmt = guard
                    .prepare(
                        "SELECT
                            f.id, f.path, f.parent_dir, f.file_name, f.file_size, f.mtime_secs,
                            f.page_count, f.title, f.author, f.is_encrypted, f.has_text_layer,
                            f.is_valid, f.is_favorite, f.last_opened_at,
                            pages_fts.page_number,
                            snippet(pages_fts, 5, char(30), char(31), '…', 18),
                            pages_fts.body_text
                         FROM pages_fts
                         JOIN files f ON f.id = pages_fts.file_id
                         WHERE pages_fts MATCH ?1
                         ORDER BY bm25(pages_fts, 0.0, 0.0, 5.0, 3.0, 2.0, 1.0, 1.0)
                         LIMIT ?2",
                    )
                    .map_err(|e| format!("Prepare FTS5 search failed: {e}"))?;

                let rows = stmt
                    .query_map(params![expr, (limit * 2) as i64], |row| {
                        let rec = map_file_row(row)?;
                        let page_num: i64 = row.get(14)?;
                        let snippet: String = row.get(15)?;
                        let body_text: String = row.get(16)?;
                        Ok((rec, page_num, snippet, body_text))
                    })
                    .map_err(|e| format!("Execute FTS5 search failed: {e}"))?;
                rows.flatten().collect()
            };

            for (rec, page_num, raw_snip, body_text) in raw_items {
                if !Path::new(&rec.path).is_file() {
                    continue;
                }
                let key = (rec.id, page_num);
                if !seen_file_page.insert(key) {
                    continue;
                }
                let matched_page = if page_num > 0 {
                    Some(page_num as u32)
                } else {
                    None
                };
                let snippet = if page_num == 0 {
                    rec.title
                        .clone()
                        .unwrap_or_else(|| "Matched filename / document metadata".to_string())
                } else if raw_snip.contains('\u{001E}') {
                    raw_snip
                        .replace('\u{001E}', "«")
                        .replace('\u{001F}', "»")
                        .replace(['\r', '\n'], " ")
                } else {
                    build_highlighted_snippet(&body_text, &norm_query, &rev_queries)
                };
                hits.push(LibrarySearchHit {
                    file: rec,
                    matched_page,
                    snippet,
                });
                if hits.len() >= limit {
                    return Ok(hits);
                }
            }
        }

        // Pass 2: Normalized substring + visual-reversed Arabic fallback so prefixed Arabic words
        // (e.g. searching "بحرين" finds "البحرين") and visually reversed Arabic PDFs also match.
        let like_primary = format!("%{}%", escape_sqlite_like(&norm_query));
        let like_rev1 = rev_queries
            .first()
            .map(|r| format!("%{}%", escape_sqlite_like(r)));
        let like_rev2 = rev_queries
            .get(1)
            .map(|r| format!("%{}%", escape_sqlite_like(r)));

        let fallback_items: Vec<(IndexedPdfRecord, i64, String)> = {
            let guard = self.read_conn.lock().unwrap_or_else(|e| e.into_inner());
            if let (Some(ref r1), Some(ref r2)) = (&like_rev1, &like_rev2) {
                let mut stmt = guard
                    .prepare(
                        "SELECT
                            f.id, f.path, f.parent_dir, f.file_name, f.file_size, f.mtime_secs,
                            f.page_count, f.title, f.author, f.is_encrypted, f.has_text_layer,
                            f.is_valid, f.is_favorite, f.last_opened_at,
                            pages_fts.page_number,
                            pages_fts.body_text
                         FROM pages_fts
                         JOIN files f ON f.id = pages_fts.file_id
                         WHERE (pages_fts.page_number = 0 AND (
                                    pages_fts.file_name LIKE ?1 ESCAPE '\\'
                                 OR pages_fts.title LIKE ?1 ESCAPE '\\'
                                 OR pages_fts.author LIKE ?1 ESCAPE '\\'
                                ))
                            OR (pages_fts.page_number > 0 AND (
                                    pages_fts.body_norm LIKE ?1 ESCAPE '\\'
                                 OR pages_fts.body_norm LIKE ?2 ESCAPE '\\'
                                 OR pages_fts.body_norm LIKE ?3 ESCAPE '\\'
                                ))
                         ORDER BY pages_fts.page_number ASC
                         LIMIT ?4",
                    )
                    .map_err(|e| format!("Prepare substring search failed: {e}"))?;
                let rows = stmt
                    .query_map(
                        params![like_primary, r1, r2, (limit * 2) as i64],
                        |row| Ok((map_file_row(row)?, row.get(14)?, row.get(15)?)),
                    )
                    .map_err(|e| format!("Execute substring search failed: {e}"))?;
                rows.flatten().collect()
            } else if let Some(ref r1) = like_rev1 {
                let mut stmt = guard
                    .prepare(
                        "SELECT
                            f.id, f.path, f.parent_dir, f.file_name, f.file_size, f.mtime_secs,
                            f.page_count, f.title, f.author, f.is_encrypted, f.has_text_layer,
                            f.is_valid, f.is_favorite, f.last_opened_at,
                            pages_fts.page_number,
                            pages_fts.body_text
                         FROM pages_fts
                         JOIN files f ON f.id = pages_fts.file_id
                         WHERE (pages_fts.page_number = 0 AND (
                                    pages_fts.file_name LIKE ?1 ESCAPE '\\'
                                 OR pages_fts.title LIKE ?1 ESCAPE '\\'
                                 OR pages_fts.author LIKE ?1 ESCAPE '\\'
                                ))
                            OR (pages_fts.page_number > 0 AND (
                                    pages_fts.body_norm LIKE ?1 ESCAPE '\\'
                                 OR pages_fts.body_norm LIKE ?2 ESCAPE '\\'
                                ))
                         ORDER BY pages_fts.page_number ASC
                         LIMIT ?3",
                    )
                    .map_err(|e| format!("Prepare substring search failed: {e}"))?;
                let rows = stmt
                    .query_map(params![like_primary, r1, (limit * 2) as i64], |row| {
                        Ok((map_file_row(row)?, row.get(14)?, row.get(15)?))
                    })
                    .map_err(|e| format!("Execute substring search failed: {e}"))?;
                rows.flatten().collect()
            } else {
                let mut stmt = guard
                    .prepare(
                        "SELECT
                            f.id, f.path, f.parent_dir, f.file_name, f.file_size, f.mtime_secs,
                            f.page_count, f.title, f.author, f.is_encrypted, f.has_text_layer,
                            f.is_valid, f.is_favorite, f.last_opened_at,
                            pages_fts.page_number,
                            pages_fts.body_text
                         FROM pages_fts
                         JOIN files f ON f.id = pages_fts.file_id
                         WHERE (pages_fts.page_number = 0 AND (
                                    pages_fts.file_name LIKE ?1 ESCAPE '\\'
                                 OR pages_fts.title LIKE ?1 ESCAPE '\\'
                                 OR pages_fts.author LIKE ?1 ESCAPE '\\'
                                ))
                            OR (pages_fts.page_number > 0 AND pages_fts.body_norm LIKE ?1 ESCAPE '\\')
                         ORDER BY pages_fts.page_number ASC
                         LIMIT ?2",
                    )
                    .map_err(|e| format!("Prepare substring search failed: {e}"))?;
                let rows = stmt
                    .query_map(params![like_primary, (limit * 2) as i64], |row| {
                        Ok((map_file_row(row)?, row.get(14)?, row.get(15)?))
                    })
                    .map_err(|e| format!("Execute substring search failed: {e}"))?;
                rows.flatten().collect()
            }
        };

        for (rec, page_num, body_text) in fallback_items {
            if !Path::new(&rec.path).is_file() {
                continue;
            }
            let key = (rec.id, page_num);
            if !seen_file_page.insert(key) {
                continue;
            }
            let matched_page = if page_num > 0 {
                Some(page_num as u32)
            } else {
                None
            };
            let snippet = if page_num == 0 {
                rec.title
                    .clone()
                    .unwrap_or_else(|| "Matched filename / document metadata".to_string())
            } else {
                build_highlighted_snippet(&body_text, &norm_query, &rev_queries)
            };
            hits.push(LibrarySearchHit {
                file: rec,
                matched_page,
                snippet,
            });
            if hits.len() >= limit {
                break;
            }
        }

        Ok(hits)
    }
}

/// Builds a readable UTF-8 snippet around the first normalized (or visual-reversed Arabic) match
/// inside `body_text`, wrapping the matched range with `«` and `»`.
fn build_highlighted_snippet(
    body_text: &str,
    norm_query: &str,
    rev_queries: &[String],
) -> String {
    let cleaned = body_text.replace(['\r', '\n'], " ");
    let indexed: Vec<(usize, char)> = cleaned.char_indices().collect();
    if indexed.is_empty() {
        return String::new();
    }

    let (norm_chars, byte_offsets) = normalize_indexed_chars_for_search(&indexed, true);
    let find_slice = |q: &str| -> Option<(usize, usize)> {
        let q_chars: Vec<char> = q.chars().collect();
        if q_chars.is_empty() || norm_chars.len() < q_chars.len() {
            return None;
        }
        for i in 0..=(norm_chars.len() - q_chars.len()) {
            if norm_chars[i..i + q_chars.len()] == q_chars[..] {
                return Some((i, i + q_chars.len()));
            }
        }
        None
    };

    let Some((m_start, m_end)) = find_slice(norm_query)
        .or_else(|| rev_queries.iter().find_map(|rq| find_slice(rq)))
    else {
        let fallback: String = cleaned.chars().take(90).collect();
        return fallback.trim().to_string();
    };

    let match_byte_start = byte_offsets[m_start];
    let last_char_byte = byte_offsets[m_end - 1];
    let mut match_byte_end = cleaned[last_char_byte..]
        .chars()
        .next()
        .map(|c| last_char_byte + c.len_utf8())
        .unwrap_or(cleaned.len());
    // Keep trailing combining marks (e.g. Arabic shadda/harakat) attached inside `«...»`.
    while let Some(next_ch) = cleaned[match_byte_end..].chars().next() {
        if is_search_ignored_char(next_ch) {
            match_byte_end += next_ch.len_utf8();
        } else {
            break;
        }
    }

    let char_positions: Vec<usize> = cleaned.char_indices().map(|(b, _)| b).collect();
    let start_char_idx = char_positions
        .binary_search(&match_byte_start)
        .unwrap_or(0);
    let end_char_idx = char_positions
        .binary_search(&match_byte_end)
        .unwrap_or(char_positions.len());

    let win_start_idx = start_char_idx.saturating_sub(32);
    let win_end_idx = (end_char_idx + 44).min(char_positions.len());
    let win_byte_start = char_positions.get(win_start_idx).copied().unwrap_or(0);
    let win_byte_end = char_positions
        .get(win_end_idx)
        .copied()
        .unwrap_or(cleaned.len());

    let prefix_ellipsis = if win_start_idx > 0 { "…" } else { "" };
    let suffix_ellipsis = if win_end_idx < char_positions.len() {
        "…"
    } else {
        ""
    };

    format!(
        "{prefix_ellipsis}{}«{}»{}{suffix_ellipsis}",
        &cleaned[win_byte_start..match_byte_start],
        &cleaned[match_byte_start..match_byte_end],
        &cleaned[match_byte_end..win_byte_end]
    )
}

fn map_file_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<IndexedPdfRecord> {
    Ok(IndexedPdfRecord {
        id: row.get(0)?,
        path: row.get(1)?,
        parent_dir: row.get(2)?,
        file_name: row.get(3)?,
        file_size: row.get::<_, i64>(4)? as u64,
        mtime_secs: row.get(5)?,
        page_count: row.get::<_, Option<u32>>(6)?,
        title: row.get(7)?,
        author: row.get(8)?,
        is_encrypted: row.get::<_, i32>(9)? != 0,
        has_text_layer: row.get::<_, i32>(10)? != 0,
        is_valid: row.get::<_, i32>(11)? != 0,
        is_favorite: row.get::<_, i32>(12)? != 0,
        last_opened_at: row.get(13)?,
    })
}

/// Converts arbitrary user input (even containing `#`, `"`, `(`, `*`, `-`) into a
/// syntax-error-proof SQLite FTS5 prefix match expression.
pub fn build_safe_fts5_query(raw: &str) -> Option<String> {
    let tokens: Vec<String> = raw
        .split(|c: char| !c.is_alphanumeric())
        .filter(|tok| !tok.is_empty())
        .map(|tok| format!("\"{}\"*", tok.replace('"', "")))
        .collect();

    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" AND "))
    }
}

pub fn escape_sqlite_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for ch in input.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

pub fn normalize_path_str(path: &Path) -> String {
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let stripped = strip_win_verbatim_prefix(&canonical);
    let trimmed = stripped.trim_end_matches(['\\', '/']);
    // Preserve trailing backslash on Windows drive roots (`C:` -> `C:\`)
    let bytes = trimmed.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        format!("{trimmed}\\")
    } else {
        trimmed.to_string()
    }
}

pub fn file_size_and_mtime(path: &Path) -> (u64, i64) {
    match fs::metadata(path) {
        Ok(meta) => {
            let size = meta.len();
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            (size, mtime)
        }
        Err(_) => (0, 0),
    }
}

pub fn compute_file_fingerprint(path: &Path) -> Result<String, String> {
    let mut file =
        fs::File::open(path).map_err(|e| format!("Failed to open {:?} for hash: {e}", path))?;
    let len = file
        .metadata()
        .map_err(|e| format!("Failed to stat {:?}: {e}", path))?
        .len();

    let mut hasher = Sha256::new();
    hasher.update(len.to_le_bytes());

    let mut head = [0u8; 8192];
    let n_head = file
        .read(&mut head)
        .map_err(|e| format!("Read head failed: {e}"))?;
    hasher.update(&head[..n_head]);

    if len > 8192 {
        let tail_offset = len.saturating_sub(8192);
        file.seek(SeekFrom::Start(tail_offset))
            .map_err(|e| format!("Seek tail failed: {e}"))?;
        let mut tail = [0u8; 8192];
        let n_tail = file
            .read(&mut tail)
            .map_err(|e| format!("Read tail failed: {e}"))?;
        hasher.update(&tail[..n_tail]);
    }

    let digest = hasher.finalize();
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

fn unix_now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fts5_search_indexes_pages_strips_encrypted_body_and_tracks_moves() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let db = LibraryDb::open(&tmp.path().join("index.db")).expect("open db");

        let folder_a = tmp.path().join("FolderA");
        let folder_b = tmp.path().join("FolderB");
        fs::create_dir_all(&folder_a).expect("dir a");
        fs::create_dir_all(&folder_b).expect("dir b");

        let invoice_path = folder_a.join("acme_invoice.pdf");
        fs::write(&invoice_path, b"%PDF-1.7 sample invoice bytes 12345").expect("write invoice");
        let fp = compute_file_fingerprint(&invoice_path).expect("fp");
        let norm_invoice = normalize_path_str(&invoice_path);

        db.upsert_indexed_pdf(ExtractedPdfIndexData {
            path: norm_invoice.clone(),
            parent_dir: normalize_path_str(&folder_a),
            file_name: "acme_invoice.pdf".to_string(),
            file_size: 35,
            mtime_secs: 1700000000,
            fingerprint: fp.clone(),
            page_count: Some(2),
            title: Some("Annual Hosting Statement".to_string()),
            author: None,
            is_encrypted: false,
            is_valid: true,
            page_texts: vec![
                (1, "Welcome to ACME Cloud Services".to_string()),
                (2, "Total balance payable: 495.00 USD before Friday".to_string()),
            ],
        })
        .expect("upsert invoice");

        // Mark as favorite
        assert!(db.toggle_favorite(&norm_invoice).expect("star"));

        // Encrypted PDF must NEVER index body_text even if passed accidentally
        let secret_path = folder_a.join("bank_locked.pdf");
        fs::write(&secret_path, b"%PDF-1.7 encrypted bytes").expect("write encrypted");
        db.upsert_indexed_pdf(ExtractedPdfIndexData {
            path: normalize_path_str(&secret_path),
            parent_dir: normalize_path_str(&folder_a),
            file_name: "bank_locked.pdf".to_string(),
            file_size: 24,
            mtime_secs: 1700000001,
            fingerprint: "encfp".to_string(),
            page_count: None,
            title: None,
            author: None,
            is_encrypted: true,
            is_valid: true,
            page_texts: vec![(1, "TOPSECRETPHRASE999".to_string())],
        })
        .expect("upsert encrypted");

        // Search punctuation-heavy query matching page 2
        let hits = db.search("payable: #495.00 (USD)", 20).expect("search");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].matched_page, Some(2));
        assert!(hits[0].snippet.contains("«495»"));

        // Verify encrypted body text was NOT stored in FTS5, while filename search still finds it
        assert!(db
            .search("TOPSECRETPHRASE999", 20)
            .expect("secret search")
            .is_empty());
        assert_eq!(
            db.search("bank_locked", 20).expect("filename search").len(),
            1
        );

        // Simulate external move in Windows Explorer from FolderA -> FolderB
        let moved_invoice = folder_b.join("acme_invoice_renamed.pdf");
        fs::rename(&invoice_path, &moved_invoice).expect("move file");

        db.upsert_indexed_pdf(ExtractedPdfIndexData {
            path: normalize_path_str(&moved_invoice),
            parent_dir: normalize_path_str(&folder_b),
            file_name: "acme_invoice_renamed.pdf".to_string(),
            file_size: 35,
            mtime_secs: 1700000005,
            fingerprint: fp,
            page_count: Some(2),
            title: Some("Annual Hosting Statement".to_string()),
            author: None,
            is_encrypted: false,
            is_valid: true,
            page_texts: vec![(1, "Welcome to ACME Cloud Services".to_string())],
        })
        .expect("upsert moved");

        let favs = db.list_favorites().expect("favorites");
        assert_eq!(favs.len(), 1);
        assert_eq!(favs[0].file_name, "acme_invoice_renamed.pdf");

        // Removing from Recents clears history without deleting the file or unstarring Favorites
        db.record_opened(&moved_invoice).expect("record opened");
        assert_eq!(db.list_recents(10).expect("recents before").len(), 1);
        db.remove_from_recents(&[normalize_path_str(&moved_invoice)])
            .expect("remove from recents");
        assert!(db.list_recents(10).expect("recents after").is_empty());
        assert!(moved_invoice.is_file());
        assert_eq!(db.list_favorites().expect("favorites preserved").len(), 1);

        db.record_opened(&moved_invoice).expect("record opened again");
        db.clear_all_recents().expect("clear all recents");
        assert!(db.list_recents(10).expect("recents cleared").is_empty());
        assert!(moved_invoice.is_file());
    }

    #[test]
    fn preserves_drive_root_and_escapes_like_wildcards_on_prefix_remove() {
        assert_eq!(normalize_path_str(Path::new(r"D:\")), r"D:\");
        assert_eq!(escape_sqlite_like(r"C:\tax_2026\100%"), r"C:\\tax\_2026\\100\%");

        let tmp = tempfile::tempdir().expect("tempdir");
        let db = LibraryDb::open(&tmp.path().join("index.db")).expect("open db");

        let dir_under = tmp.path().join("tax_2026");
        let dir_other = tmp.path().join("taxX2026");
        fs::create_dir_all(&dir_under).unwrap();
        fs::create_dir_all(&dir_other).unwrap();
        let file_under = dir_under.join("a.pdf");
        let file_other = dir_other.join("b.pdf");
        fs::write(&file_under, b"%PDF-1.7 under").unwrap();
        fs::write(&file_other, b"%PDF-1.7 other").unwrap();

        for (p, dir, name, fp) in [
            (&file_under, &dir_under, "a.pdf", "fp_u"),
            (&file_other, &dir_other, "b.pdf", "fp_o"),
        ] {
            db.upsert_indexed_pdf(ExtractedPdfIndexData {
                path: normalize_path_str(p),
                parent_dir: normalize_path_str(dir),
                file_name: name.to_string(),
                file_size: 16,
                mtime_secs: 1700000010,
                fingerprint: fp.to_string(),
                page_count: Some(1),
                title: None,
                author: None,
                is_encrypted: false,
                is_valid: true,
                page_texts: vec![],
            })
            .expect("upsert");
        }

        db.remove_by_path_prefix(&dir_under.to_string_lossy())
            .expect("remove prefix");
        assert!(db
            .list_files_in_dir(&dir_under.to_string_lossy())
            .unwrap()
            .is_empty());
        assert_eq!(
            db.list_files_in_dir(&dir_other.to_string_lossy())
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn matches_arabic_diacritics_presentation_forms_prefixed_and_reversed_text() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let db = LibraryDb::open(&tmp.path().join("index.db")).expect("open db");

        let ar_pdf = tmp.path().join("calendar.pdf");
        fs::write(&ar_pdf, b"%PDF-1.7 arabic").unwrap();

        let visual_shaped = crate::pdf::rtl_shaping::prepare_line_for_pdfium("الشهادة الجامعية");
        db.upsert_indexed_pdf(ExtractedPdfIndexData {
            path: normalize_path_str(&ar_pdf),
            parent_dir: normalize_path_str(tmp.path()),
            file_name: "calendar.pdf".to_string(),
            file_size: 15,
            mtime_secs: 1700000020,
            fingerprint: "fp_ar".to_string(),
            page_count: Some(2),
            title: None,
            author: None,
            is_encrypted: false,
            is_valid: true,
            page_texts: vec![
                (1, "التقويم الأكاديمي\u{0651} - جامعة البحرين ٢٠٢٦".to_string()),
                (2, visual_shaped.visual_text),
            ],
        })
        .expect("upsert arabic pdf");

        // 1. Bare alef + no shadda matches "الأكاديميّ"
        let h1 = db.search("الاكاديمي", 10).expect("search academic");
        assert_eq!(h1.len(), 1);
        assert_eq!(h1[0].matched_page, Some(1));
        assert!(h1[0].snippet.contains('«'));

        // 2. Prefix-stripped substring "بحرين" matches "البحرين"
        let h2 = db.search("بحرين", 10).expect("search bahrain");
        assert_eq!(h2.len(), 1);
        assert_eq!(h2[0].matched_page, Some(1));

        // 3. ASCII year "2026" matches Arabic-Indic "٢٠٢٦"
        let h3 = db.search("2026", 10).expect("search year");
        assert_eq!(h3.len(), 1);
        assert_eq!(h3[0].matched_page, Some(1));

        // 4. Visual-order Presentation Forms Arabic on page 2 matches logical query "الجامعيه"
        let h4 = db.search("الجامعيه", 10).expect("search visual rtl");
        assert_eq!(h4.len(), 1);
        assert_eq!(h4[0].matched_page, Some(2));

        // 5. External recent opened via record_opened is immediately searchable and tracked
        let ext_pdf = tmp.path().join("external_recent.pdf");
        fs::write(&ext_pdf, b"%PDF-1.7 ext").unwrap();
        db.record_opened(&ext_pdf).expect("record external recent");
        assert_eq!(db.search("external_recent", 10).unwrap().len(), 1);
        assert!(db
            .list_tracked_paths()
            .iter()
            .any(|p| p.to_ascii_lowercase().ends_with("external_recent.pdf")));

        // Removing from Recents and pruning untracked outside linked folders removes ghost search hits
        db.remove_from_recents(&[normalize_path_str(&ext_pdf)])
            .expect("remove ext recent");
        assert_eq!(db.prune_untracked_outside_folders(&[]).unwrap(), 2);
        assert!(db.search("external_recent", 10).unwrap().is_empty());
    }
}
