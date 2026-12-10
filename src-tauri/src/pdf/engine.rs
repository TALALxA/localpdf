use pdfium_render::prelude::*;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Google's C++ `pdfium.dll` C API is not re-entrant across concurrent OS threads.
/// All calls into PDFium MUST hold this global lock to guarantee memory safety.
static PDFIUM_GLOBAL_LOCK: Mutex<()> = Mutex::new(());

pub struct PdfEngine {
    dll_path: Option<PathBuf>,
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
        Self { dll_path: found }
    }

    /// Executes a closure exclusively against a live `Pdfium` instance.
    pub fn with_pdfium<T, F>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&Pdfium) -> Result<T, String>,
    {
        let _guard = PDFIUM_GLOBAL_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let pdfium = self.bind_pdfium()?;
        f(&pdfium)
    }

    fn bind_pdfium(&self) -> Result<Pdfium, String> {
        let dll = self.dll_path.as_ref().ok_or_else(|| {
            "pdfium.dll was not found. Run `npm run setup:pdfium` first.".to_string()
        })?;
        let bindings = Pdfium::bind_to_library(dll.to_string_lossy().as_ref())
            .map_err(|e| format!("Failed to load pdfium.dll at {:?}: {e}", dll))?;
        Ok(Pdfium::new(bindings))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
