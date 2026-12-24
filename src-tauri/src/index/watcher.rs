use crate::index::db::{
    compute_file_fingerprint, file_size_and_mtime, normalize_path_str, ExtractedPdfIndexData,
    LibraryDb,
};
use crate::pdf::engine::PdfEngine;
use notify::{Config, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use pdfium_render::prelude::*;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

enum IndexerJob {
    ScanFolders(Vec<String>),
    UpsertFile(PathBuf),
    CheckOrPrunePath(PathBuf),
}

pub struct LibraryIndexer {
    tx: Sender<IndexerJob>,
    watched_roots: Mutex<HashSet<PathBuf>>,
    watcher: Mutex<Option<RecommendedWatcher>>,
}

impl LibraryIndexer {
    pub fn start(
        db: Arc<LibraryDb>,
        pdf_engine: Arc<PdfEngine>,
        app_handle: Option<AppHandle>,
    ) -> Arc<Self> {
        let (tx, rx) = mpsc::channel::<IndexerJob>();

        let db_worker = Arc::clone(&db);
        let pdf_worker = Arc::clone(&pdf_engine);
        let app_worker = app_handle.clone();

        thread::Builder::new()
            .name("localpdf-indexer".to_string())
            .spawn(move || run_indexer_loop(rx, db_worker, pdf_worker, app_worker))
            .expect("spawn localpdf-indexer thread");

        let tx_watcher = tx.clone();
        let watcher_res = RecommendedWatcher::new(
            move |res: notify::Result<notify::Event>| {
                if let Ok(event) = res {
                    match event.kind {
                        EventKind::Create(_) | EventKind::Modify(_) => {
                            for p in event.paths {
                                if has_skipped_path_component(&p) {
                                    continue;
                                }
                                if is_pdf_path(&p) {
                                    let _ = tx_watcher.send(IndexerJob::UpsertFile(p));
                                } else if p.is_dir() && matches!(event.kind, EventKind::Create(_)) {
                                    // Newly created or moved-in directory: scan its PDFs
                                    let _ = tx_watcher.send(IndexerJob::CheckOrPrunePath(p));
                                }
                            }
                        }
                        EventKind::Remove(_) => {
                            for p in event.paths {
                                if has_skipped_path_component(&p) {
                                    continue;
                                }
                                // Only trigger removal for `.pdf` files or removed directories (no extension)
                                if is_pdf_path(&p) || p.extension().is_none() {
                                    let _ = tx_watcher.send(IndexerJob::CheckOrPrunePath(p));
                                }
                            }
                        }
                        _ => {}
                    }
                }
            },
            Config::default(),
        )
        .ok();

        Arc::new(Self {
            tx,
            watched_roots: Mutex::new(HashSet::new()),
            watcher: Mutex::new(watcher_res),
        })
    }

    /// Synchronizes active OS directory watchers with `folders` and queues a background scan.
    pub fn sync_watched_folders(&self, folders: &[String]) {
        let desired: HashSet<PathBuf> = folders
            .iter()
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .collect();

        {
            let mut roots_guard = self
                .watched_roots
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let mut watcher_guard = self.watcher.lock().unwrap_or_else(|e| e.into_inner());

            if let Some(watcher) = watcher_guard.as_mut() {
                for old in roots_guard.difference(&desired) {
                    let _ = watcher.unwatch(old);
                }
                for added in desired.difference(&roots_guard) {
                    let _ = watcher.watch(added, RecursiveMode::Recursive);
                }
            }
            *roots_guard = desired;
        }

        let _ = self.tx.send(IndexerJob::ScanFolders(folders.to_vec()));
    }

    pub fn enqueue_file(&self, path: PathBuf) {
        let _ = self.tx.send(IndexerJob::UpsertFile(path));
    }
}

fn run_indexer_loop(
    rx: Receiver<IndexerJob>,
    db: Arc<LibraryDb>,
    pdf_engine: Arc<PdfEngine>,
    app_handle: Option<AppHandle>,
) {
    while let Ok(first_job) = rx.recv() {
        let mut batch = vec![first_job];
        // Coalesce burst filesystem events over a short 250ms debounce window
        let deadline = Instant::now() + Duration::from_millis(250);
        while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
            match rx.recv_timeout(remaining) {
                Ok(job) => batch.push(job),
                Err(_) => break,
            }
        }

        let mut changed = false;
        let mut need_prune = false;
        let mut latest_linked_folders: Option<Vec<String>> = None;
        let mut seen_upserts = HashSet::new();

        for job in batch {
            match job {
                IndexerJob::ScanFolders(folders) => {
                    latest_linked_folders = Some(folders.clone());
                    for folder in folders {
                        let root = PathBuf::from(&folder);
                        if root.is_dir() && scan_directory_recursive(&root, &db, &pdf_engine) > 0 {
                            changed = true;
                        }
                    }
                    // Also refresh any stale tracked Recents / Favorites living outside Linked Folders
                    for tracked_path in db.list_tracked_paths() {
                        let p = PathBuf::from(&tracked_path);
                        if p.is_file() && is_pdf_path(&p) {
                            let norm = normalize_path_str(&p);
                            if seen_upserts.insert(norm)
                                && index_single_pdf_if_needed(&p, &db, &pdf_engine)
                            {
                                changed = true;
                            }
                        }
                    }
                    need_prune = true;
                }
                IndexerJob::UpsertFile(p) => {
                    if p.is_file() && is_pdf_path(&p) {
                        let norm = normalize_path_str(&p);
                        if seen_upserts.insert(norm)
                            && index_single_pdf_if_needed(&p, &db, &pdf_engine)
                        {
                            changed = true;
                        }
                    } else if !p.exists() && is_pdf_path(&p) {
                        let _ = db.remove_by_path_prefix(&normalize_path_str(&p));
                        changed = true;
                    }
                }
                IndexerJob::CheckOrPrunePath(p) => {
                    if p.is_dir() {
                        if scan_directory_recursive(&p, &db, &pdf_engine) > 0 {
                            changed = true;
                        }
                    } else if p.is_file() && is_pdf_path(&p) {
                        if index_single_pdf_if_needed(&p, &db, &pdf_engine) {
                            changed = true;
                        }
                    } else if !p.exists() {
                        let _ = db.remove_by_path_prefix(&normalize_path_str(&p));
                        changed = true;
                    }
                }
            }
        }

        if need_prune {
            if let Some(ref linked) = latest_linked_folders {
                if let Ok(pruned) = db.prune_untracked_outside_folders(linked) {
                    if pruned > 0 {
                        changed = true;
                    }
                }
            }
            if let Ok(pruned) = db.prune_missing_files() {
                if pruned > 0 {
                    changed = true;
                }
            }
        }

        if changed {
            if let Some(app) = &app_handle {
                let _ = app.emit("library-updated", ());
            }
        }
    }
}

pub fn scan_directory_recursive(root: &Path, db: &LibraryDb, pdf_engine: &PdfEngine) -> usize {
    let mut updated_count = 0usize;
    let mut stack = vec![root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if should_skip_dir_or_file(name) {
                continue;
            }
            if path.is_dir() {
                stack.push(path);
            } else if path.is_file() && is_pdf_path(&path) {
                if index_single_pdf_if_needed(&path, db, pdf_engine) {
                    updated_count += 1;
                }
            }
        }
    }
    updated_count
}

pub fn index_single_pdf_if_needed(
    pdf_path: &Path,
    db: &LibraryDb,
    pdf_engine: &PdfEngine,
) -> bool {
    if !pdf_path.is_file() || !is_pdf_path(pdf_path) {
        return false;
    }
    let norm_path = normalize_path_str(pdf_path);
    let (file_size, mtime_secs) = file_size_and_mtime(pdf_path);

    if db.is_up_to_date(&norm_path, file_size, mtime_secs) {
        return false;
    }

    if let Some(extracted) = extract_pdf_for_index(pdf_engine, pdf_path, &norm_path, file_size, mtime_secs) {
        db.upsert_indexed_pdf(extracted).is_ok()
    } else {
        false
    }
}

fn extract_pdf_for_index(
    pdf_engine: &PdfEngine,
    pdf_path: &Path,
    norm_path: &str,
    file_size: u64,
    mtime_secs: i64,
) -> Option<ExtractedPdfIndexData> {
    let parent_dir = pdf_path
        .parent()
        .map(normalize_path_str)
        .unwrap_or_default();
    let file_name = pdf_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| norm_path.to_string());

    let fingerprint = compute_file_fingerprint(pdf_path).ok()?;

    if file_size == 0 {
        return Some(ExtractedPdfIndexData {
            path: norm_path.to_string(),
            parent_dir,
            file_name,
            file_size,
            mtime_secs,
            fingerprint,
            page_count: None,
            title: None,
            author: None,
            is_encrypted: false,
            is_valid: false,
            page_texts: Vec::new(),
        });
    }

    let inspect_res = pdf_engine.with_pdfium_background(|pdfium| match pdfium.load_pdf_from_file(pdf_path, None) {
        Ok(doc) => {
            let page_count = u32::from(doc.pages().len());
            let title = doc
                .metadata()
                .get(PdfDocumentMetadataTagType::Title)
                .map(|t| t.value().trim().to_string())
                .filter(|s| !s.is_empty());
            let author = doc
                .metadata()
                .get(PdfDocumentMetadataTagType::Author)
                .map(|t| t.value().trim().to_string())
                .filter(|s| !s.is_empty());

            let mut page_texts = Vec::with_capacity(page_count as usize);
            for (idx, page) in doc.pages().iter().enumerate() {
                if let Ok(text_obj) = page.text() {
                    let body = text_obj.all();
                    if !body.trim().is_empty() {
                        page_texts.push(((idx as u32) + 1, body));
                    }
                }
            }

            Ok(ExtractedPdfIndexData {
                path: norm_path.to_string(),
                parent_dir: parent_dir.clone(),
                file_name: file_name.clone(),
                file_size,
                mtime_secs,
                fingerprint: fingerprint.clone(),
                page_count: Some(page_count),
                title,
                author,
                is_encrypted: false,
                is_valid: true,
                page_texts,
            })
        }
        Err(PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::PasswordError)) => {
            Ok(ExtractedPdfIndexData {
                path: norm_path.to_string(),
                parent_dir: parent_dir.clone(),
                file_name: file_name.clone(),
                file_size,
                mtime_secs,
                fingerprint: fingerprint.clone(),
                page_count: None,
                title: None,
                author: None,
                is_encrypted: true,
                is_valid: true,
                page_texts: Vec::new(),
            })
        }
        Err(_) => Ok(ExtractedPdfIndexData {
            path: norm_path.to_string(),
            parent_dir: parent_dir.clone(),
            file_name: file_name.clone(),
            file_size,
            mtime_secs,
            fingerprint: fingerprint.clone(),
            page_count: None,
            title: None,
            author: None,
            is_encrypted: false,
            is_valid: false,
            page_texts: Vec::new(),
        }),
    });

    inspect_res.ok()
}

pub fn is_pdf_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false)
}

pub fn should_skip_dir_or_file(name: &str) -> bool {
    name.starts_with('.')
        || name.ends_with(".tmp")
        || name.eq_ignore_ascii_case("$RECYCLE.BIN")
        || name.eq_ignore_ascii_case("System Volume Information")
        || name.eq_ignore_ascii_case("node_modules")
        || name.eq_ignore_ascii_case("target")
}

/// Returns `true` if any normal path segment belongs to an ignored directory/file
/// (e.g. `.git`, `node_modules`, `target`, or LocalPDF `.tmp` staging writes).
pub fn has_skipped_path_component(path: &Path) -> bool {
    path.components().any(|c| match c {
        std::path::Component::Normal(os) => os
            .to_str()
            .map(should_skip_dir_or_file)
            .unwrap_or(false),
        _ => false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_real_pdf_and_handles_corrupt_zero_byte_files_gracefully() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let db = LibraryDb::open(&tmp.path().join("index.db")).expect("db");
        let engine = PdfEngine::discover(None, None);

        let docs_dir = tmp.path().join("LinkedDocs");
        fs::create_dir_all(&docs_dir).expect("docs dir");

        // 1. Valid PDF with text on page 1
        let good_pdf = docs_dir.join("receipt_2026.pdf");
        engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                let mut page = doc
                    .pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| e.to_string())?;
                let font = doc.fonts_mut().helvetica();
                let mut text_obj = PdfPageTextObject::new(
                    &doc,
                    "Subscription Renewal Paid 89.00",
                    font,
                    PdfPoints::new(14.0),
                )
                .map_err(|e| e.to_string())?;
                text_obj
                    .translate(PdfPoints::new(72.0), PdfPoints::new(700.0))
                    .map_err(|e| e.to_string())?;
                page.objects_mut()
                    .add_text_object(text_obj)
                    .map_err(|e| e.to_string())?;
                doc.save_to_file(&good_pdf).map_err(|e| e.to_string())?;
                Ok(())
            })
            .expect("create good pdf with text");

        // 2. Corrupt 0-byte PDF
        let broken_pdf = docs_dir.join("corrupt_empty.pdf");
        fs::write(&broken_pdf, b"").expect("write 0 byte pdf");

        let indexed = scan_directory_recursive(&docs_dir, &db, &engine);
        assert_eq!(indexed, 2);

        let files = db
            .list_files_in_dir(&normalize_path_str(&docs_dir))
            .expect("list files");
        assert_eq!(files.len(), 2);

        let corrupt_entry = files
            .iter()
            .find(|f| f.file_name == "corrupt_empty.pdf")
            .expect("corrupt entry");
        assert!(!corrupt_entry.is_valid);

        let hits = db.search("Renewal 89.00", 10).expect("fts search");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].file.file_name, "receipt_2026.pdf");
        assert_eq!(hits[0].matched_page, Some(1));
    }

    #[test]
    fn skips_hidden_build_and_temp_paths_in_watcher_filter() {
        assert!(has_skipped_path_component(Path::new(r"C:\Docs\.git\objects\aa")));
        assert!(has_skipped_path_component(Path::new(r"C:\Proj\node_modules\pkg\a.pdf")));
        assert!(has_skipped_path_component(Path::new(r"C:\Proj\target\debug\a.pdf")));
        assert!(has_skipped_path_component(Path::new(r"C:\Docs\.report.1234.tmp")));
        assert!(!has_skipped_path_component(Path::new(r"C:\Docs\Invoices\2026\a.pdf")));
    }
}
