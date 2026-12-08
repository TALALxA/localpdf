use crate::settings::strip_win_verbatim_prefix;
use pdfium_render::prelude::*;
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use zeroize::Zeroizing;

/// Google's C++ `pdfium.dll` C API is not re-entrant across concurrent OS threads.
/// All calls into PDFium MUST hold this global lock to guarantee memory safety.
static PDFIUM_GLOBAL_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfQuickSummary {
    pub path: String,
    pub file_name: String,
    pub file_size_bytes: u64,
    pub page_count: Option<u32>,
    pub is_encrypted: bool,
    pub title: Option<String>,
    pub author: Option<String>,
    pub error_message: Option<String>,
}

pub struct PdfEngine {
    dll_path: Option<PathBuf>,
}

impl PdfEngine {
    /// Discovers `pdfium.dll` across Tauri bundled resources, portable `<exe_dir>`,
    /// or the workspace `src-tauri/resources/pdfium.dll` directory during development/tests.
    pub fn discover(resource_dir: Option<&Path>, exe_dir: Option<&Path>) -> Self {
        let mut candidates: Vec<PathBuf> = Vec::new();

        if let Some(res) = resource_dir {
            candidates.push(res.join("resources").join("pdfium.dll"));
            candidates.push(res.join("pdfium.dll"));
        }
        if let Some(exe) = exe_dir {
            candidates.push(exe.join("resources").join("pdfium.dll"));
            candidates.push(exe.join("pdfium.dll"));
        }

        let manifest_res = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("pdfium.dll");
        candidates.push(manifest_res);

        let found = candidates.into_iter().find(|p| p.is_file());
        Self { dll_path: found }
    }

    pub fn dll_path_display(&self) -> String {
        self.dll_path
            .as_ref()
            .map(|p| strip_win_verbatim_prefix(p))
            .unwrap_or_else(|| "pdfium.dll not found (run scripts/setup-pdfium.ps1)".to_string())
    }

    pub fn bundled_fonts_dir(&self) -> Option<PathBuf> {
        if let Some(dir) = self
            .dll_path
            .as_ref()
            .and_then(|p| p.parent())
            .map(|d| d.join("fonts"))
            .filter(|d| d.is_dir())
        {
            return Some(dir);
        }
        let manifest_fonts = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("fonts");
        if manifest_fonts.is_dir() {
            Some(manifest_fonts)
        } else {
            None
        }
    }

    /// Verifies that `pdfium.dll` can be dynamically bound cleanly.
    pub fn verify_available(&self) -> bool {
        let _guard = PDFIUM_GLOBAL_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        self.bind_pdfium().is_ok()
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

    /// Inspects a local PDF's page count, encryption status, and basic metadata.
    /// Any supplied password is held in a `Zeroizing<String>` and wiped on return.
    pub fn inspect_pdf_summary(
        &self,
        pdf_path: &Path,
        password: Option<String>,
    ) -> PdfQuickSummary {
        let display_path = pdf_path
            .canonicalize()
            .map(|c| strip_win_verbatim_prefix(&c))
            .unwrap_or_else(|_| pdf_path.to_string_lossy().into_owned());

        let file_name = pdf_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| display_path.clone());

        let file_size_bytes = fs::metadata(pdf_path).map(|m| m.len()).unwrap_or(0);

        if !pdf_path.is_file() {
            return PdfQuickSummary {
                path: display_path,
                file_name,
                file_size_bytes,
                page_count: None,
                is_encrypted: false,
                title: None,
                author: None,
                error_message: Some("PDF file does not exist on disk.".to_string()),
            };
        }

        let zeroizing_pwd: Option<Zeroizing<String>> =
            password.filter(|s| !s.is_empty()).map(Zeroizing::new);
        let supplied_password = zeroizing_pwd.is_some();

        let result = self.with_pdfium(|pdfium| {
            let pwd_ref = zeroizing_pwd.as_ref().map(|z| z.as_str());
            match pdfium.load_pdf_from_file(pdf_path, pwd_ref) {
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

                    Ok(PdfQuickSummary {
                        path: display_path.clone(),
                        file_name: file_name.clone(),
                        file_size_bytes,
                        page_count: Some(page_count),
                        is_encrypted: supplied_password,
                        title,
                        author,
                        error_message: None,
                    })
                }
                Err(PdfiumError::PdfiumLibraryInternalError(
                    PdfiumInternalError::PasswordError,
                )) => Ok(PdfQuickSummary {
                    path: display_path.clone(),
                    file_name: file_name.clone(),
                    file_size_bytes,
                    page_count: None,
                    is_encrypted: true,
                    title: None,
                    author: None,
                    error_message: if supplied_password {
                        Some("Incorrect password. Please try again.".to_string())
                    } else {
                        None
                    },
                }),
                Err(err) => Ok(PdfQuickSummary {
                    path: display_path.clone(),
                    file_name: file_name.clone(),
                    file_size_bytes,
                    page_count: None,
                    is_encrypted: false,
                    title: None,
                    author: None,
                    error_message: Some(format!("Unable to parse PDF: {err}")),
                }),
            }
        });

        match result {
            Ok(summary) => summary,
            Err(engine_err) => PdfQuickSummary {
                path: display_path,
                file_name,
                file_size_bytes,
                page_count: None,
                is_encrypted: false,
                title: None,
                author: None,
                error_message: Some(engine_err),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_pdfium_dll_and_inspects_generated_pdf() {
        let engine = PdfEngine::discover(None, None);
        assert!(
            engine.verify_available(),
            "Expected pdfium.dll to load cleanly from {}",
            engine.dll_path_display()
        );

        let tmp = tempfile::tempdir().expect("tempdir");
        let sample_pdf = tmp.path().join("sample_two_pages.pdf");

        engine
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
                Ok(())
            })
            .expect("generate sample 2-page PDF");

        let summary = engine.inspect_pdf_summary(&sample_pdf, None);
        assert_eq!(summary.error_message, None);
        assert_eq!(summary.page_count, Some(2));
        assert!(!summary.is_encrypted);
        assert!(summary.file_size_bytes > 100);
    }
}
