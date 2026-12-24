use crate::index::db::{file_size_and_mtime, normalize_path_str};
use crate::pdf::editable_overlay::strip_editable_overlay_from_path;
use pdfium_render::prelude::*;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

/// Exclusively owned wrapper around `Pdfium` protected by `PriorityPdfiumGate`.
/// SAFETY: `PriorityPdfiumGate` enforces strict mutual exclusion (`locked == true`)
/// so only one thread ever accesses the underlying `pdfium.dll` handle at any time.
struct ExclusivePdfium(Pdfium);
unsafe impl Send for ExclusivePdfium {}

#[derive(Default)]
struct PriorityGateState {
    locked: bool,
    high_waiters: usize,
    cached: Option<(PathBuf, ExclusivePdfium)>,
}

/// Single-instance, 2-tier priority gate around Google's C++ `pdfium.dll` C API.
///
/// - Binds and initializes `pdfium.dll` **once** for the lifetime of the process,
///   avoiding repeated `FPDF_InitLibrary` / `FPDF_DestroyLibrary` overhead.
/// - Interactive calls (`with_pdfium`) always preempt waiting background indexing
///   calls (`with_pdfium_background`).
struct PriorityPdfiumGate {
    state: Mutex<PriorityGateState>,
    cvar: Condvar,
}

impl PriorityPdfiumGate {
    fn global() -> &'static Self {
        static GATE: OnceLock<PriorityPdfiumGate> = OnceLock::new();
        GATE.get_or_init(|| PriorityPdfiumGate {
            state: Mutex::new(PriorityGateState::default()),
            cvar: Condvar::new(),
        })
    }

    fn execute<T, F>(&self, dll_path: &Path, high_priority: bool, f: F) -> Result<T, String>
    where
        F: FnOnce(&Pdfium) -> Result<T, String>,
    {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if high_priority {
            guard.high_waiters += 1;
            while guard.locked {
                guard = self.cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
            }
            guard.high_waiters -= 1;
        } else {
            while guard.locked || guard.high_waiters > 0 {
                guard = self.cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
            }
        }
        guard.locked = true;

        // Lazily initialize `Pdfium` once per process (or rebind if DLL path ever changes)
        let needs_bind = match guard.cached {
            Some((ref cached_path, _)) => cached_path != dll_path,
            None => true,
        };
        if needs_bind {
            let bind_res = Pdfium::bind_to_library(dll_path.to_string_lossy().as_ref())
                .map(Pdfium::new)
                .map_err(|e| format!("Failed to load pdfium.dll at {:?}: {e}", dll_path));
            match bind_res {
                Ok(instance) => {
                    guard.cached = Some((dll_path.to_path_buf(), ExclusivePdfium(instance)));
                }
                Err(err) => {
                    guard.locked = false;
                    self.cvar.notify_all();
                    return Err(err);
                }
            }
        }

        // Take ownership of the cached `Pdfium` while executing so the mutex isn't held
        // across PDFium calls (allowing waiters to enqueue and bump `high_waiters` cleanly).
        let (path_owned, exclusive) = guard.cached.take().expect("pdfium just initialized");
        drop(guard);

        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(&exclusive.0)));

        // Always restore the cached `Pdfium` instance and wake the next waiter
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.cached = Some((path_owned, exclusive));
        guard.locked = false;
        self.cvar.notify_all();
        drop(guard);

        match result {
            Ok(val) => val,
            Err(panic_payload) => std::panic::resume_unwind(panic_payload),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StrippedOverlayKey {
    norm_path: String,
    file_size: u64,
    mtime_secs: i64,
}

/// Bounded in-memory cache of stripped edit-mode PDF bytes so rendering N pages
/// or sampling Cover & Text backgrounds does not re-parse and re-serialize via `lopdf`
/// on every single page.
struct StrippedOverlayCache {
    max_entries: usize,
    max_bytes: usize,
    total_bytes: usize,
    entries: VecDeque<(StrippedOverlayKey, Option<Arc<Vec<u8>>>)>,
}

impl StrippedOverlayCache {
    fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            max_entries,
            max_bytes,
            total_bytes: 0,
            entries: VecDeque::new(),
        }
    }

    fn get(&mut self, key: &StrippedOverlayKey) -> Option<Option<Arc<Vec<u8>>>> {
        let pos = self.entries.iter().position(|(k, _)| k == key)?;
        let entry = self.entries.remove(pos)?;
        let cloned = entry.1.clone();
        self.entries.push_back(entry);
        Some(cloned)
    }

    fn insert(&mut self, key: StrippedOverlayKey, value: Option<Arc<Vec<u8>>>) {
        let entry_bytes = value.as_ref().map(|v| v.len()).unwrap_or(0);
        if entry_bytes > self.max_bytes {
            return;
        }
        if let Some(pos) = self.entries.iter().position(|(k, _)| k == &key) {
            if let Some((_, old)) = self.entries.remove(pos) {
                self.total_bytes = self
                    .total_bytes
                    .saturating_sub(old.as_ref().map(|v| v.len()).unwrap_or(0));
            }
        }
        while (self.entries.len() >= self.max_entries
            || self.total_bytes + entry_bytes > self.max_bytes)
            && !self.entries.is_empty()
        {
            if let Some((_, old)) = self.entries.pop_front() {
                self.total_bytes = self
                    .total_bytes
                    .saturating_sub(old.as_ref().map(|v| v.len()).unwrap_or(0));
            }
        }
        self.total_bytes += entry_bytes;
        self.entries.push_back((key, value));
    }
}

pub struct PdfEngine {
    dll_path: Option<PathBuf>,
    stripped_cache: Mutex<StrippedOverlayCache>,
}

impl PdfEngine {
    /// Discovers `pdfium.dll` next to the executable, inside Tauri's resource directory,
    /// or inside `src-tauri/resources/pdfium.dll` during development and tests.
    pub fn discover(resource_dir: Option<&Path>, exe_dir: Option<&Path>) -> Self {
        let mut candidates: Vec<PathBuf> = Vec::new();

        if let Some(res) = resource_dir {
            candidates.push(res.join("pdfium.dll"));
            candidates.push(res.join("resources").join("pdfium.dll"));
        }
        if let Some(exe) = exe_dir {
            candidates.push(exe.join("pdfium.dll"));
            candidates.push(exe.join("resources").join("pdfium.dll"));
        }

        let manifest_res = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("pdfium.dll");
        candidates.push(manifest_res);

        let found = candidates.into_iter().find(|p| p.is_file());
        Self {
            dll_path: found,
            stripped_cache: Mutex::new(StrippedOverlayCache::new(4, 32 * 1024 * 1024)),
        }
    }

    /// Executes an interactive (high-priority) closure against the persistent `Pdfium` instance.
    pub fn with_pdfium<T, F>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&Pdfium) -> Result<T, String>,
    {
        let dll = self.dll_path.as_ref().ok_or_else(|| {
            "PDF rendering engine could not be initialized. Please reinstall LocalPDF.".to_string()
        })?;
        PriorityPdfiumGate::global().execute(dll, true, f)
    }

    /// Executes a background (low-priority) closure (e.g., FTS5 folder indexing) that
    /// yields to any waiting interactive UI PDFium request.
    pub fn with_pdfium_background<T, F>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&Pdfium) -> Result<T, String>,
    {
        let dll = self.dll_path.as_ref().ok_or_else(|| {
            "PDF rendering engine could not be initialized. Please reinstall LocalPDF.".to_string()
        })?;
        PriorityPdfiumGate::global().execute(dll, false, f)
    }

    /// Returns cached stripped edit-mode bytes for `pdf_path` (or `None` if the PDF has no
    /// LocalPDF overlay), automatically invalidating whenever file size or mtime changes.
    pub fn get_cached_stripped_overlay_bytes(&self, pdf_path: &Path) -> Option<Arc<Vec<u8>>> {
        let (file_size, mtime_secs) = file_size_and_mtime(pdf_path);
        let key = StrippedOverlayKey {
            norm_path: normalize_path_str(pdf_path).to_ascii_lowercase(),
            file_size,
            mtime_secs,
        };

        {
            let mut guard = self.stripped_cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(hit) = guard.get(&key) {
                return hit;
            }
        }

        let computed = strip_editable_overlay_from_path(pdf_path).map(Arc::new);
        {
            let mut guard = self.stripped_cache.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(key, computed.clone());
        }
        computed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn loads_pdfium_dll_and_opens_generated_pdf() {
        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");
        let sample_pdf = tmp.path().join("sample_two_pages.pdf");

        let page_count = engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium
                    .create_new_pdf()
                    .map_err(|e| format!("create_new_pdf failed: {e}"))?;
                doc.pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| format!("page 1 failed: {e}"))?;
                doc.pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| format!("page 2 failed: {e}"))?;
                doc.save_to_file(&sample_pdf)
                    .map_err(|e| format!("save_to_file failed: {e}"))?;

                let reopened = pdfium
                    .load_pdf_from_file(&sample_pdf, None)
                    .map_err(|e| format!("load_pdf_from_file failed: {e}"))?;
                Ok(u32::from(reopened.pages().len()))
            })
            .expect("generate and reopen sample 2-page PDF");

        assert_eq!(page_count, 2);
        assert!(std::fs::metadata(&sample_pdf).expect("metadata").len() > 100);
    }

    #[test]
    fn persistent_pdfium_gate_supports_concurrent_priority_access() {
        let engine = Arc::new(PdfEngine::discover(None, None));
        let completed = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();

        for i in 0..6 {
            let eng = Arc::clone(&engine);
            let done = Arc::clone(&completed);
            handles.push(std::thread::spawn(move || {
                let res = if i % 2 == 0 {
                    eng.with_pdfium(|pdfium| {
                        let doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                        Ok(doc.pages().len())
                    })
                } else {
                    eng.with_pdfium_background(|pdfium| {
                        let doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                        Ok(doc.pages().len())
                    })
                };
                assert_eq!(res.expect("pdfium call"), 0);
                done.fetch_add(1, Ordering::SeqCst);
            }));
        }

        for h in handles {
            h.join().expect("join thread");
        }
        assert_eq!(completed.load(Ordering::SeqCst), 6);
    }
}
