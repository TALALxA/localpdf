use crate::index::db::{compute_file_fingerprint, file_size_and_mtime, normalize_path_str};
use crate::pdf::engine::PdfEngine;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ColorType, ImageEncoder};
use pdfium_render::prelude::*;
use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::path::Path;
use zeroize::Zeroizing;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfPageDimension {
    pub page_index: u32,
    pub width_pts: f32,
    pub height_pts: f32,
    pub rotation_degrees: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfBookmarkNode {
    pub title: String,
    /// 0-based destination page index, if the bookmark navigates to a page in this document.
    pub page_index: Option<u32>,
    pub children: Vec<PdfBookmarkNode>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfDocumentInfo {
    pub path: String,
    pub file_name: String,
    pub file_size_bytes: u64,
    pub is_encrypted: bool,
    pub needs_password: bool,
    pub title: Option<String>,
    pub author: Option<String>,
    pub pages: Vec<PdfPageDimension>,
    pub bookmarks: Vec<PdfBookmarkNode>,
    pub error_message: Option<String>,
}

/// Top-left normalized `[0.0, 1.0]` rectangle relative to a rendered page's width & height.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedRect {
    pub left: f32,
    pub top: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InDocSearchMatch {
    /// 0-based page index
    pub page_index: u32,
    /// Bounding highlight boxes on that page in top-left normalized `[0.0..1.0]` coordinates
    pub rects: Vec<NormalizedRect>,
}

impl PdfEngine {
    /// Opens a PDF and extracts full viewer metadata: per-page dimensions, rotation,
    /// and the recursive bookmarks/outline tree.
    pub fn get_document_info(&self, pdf_path: &Path, password: Option<String>) -> PdfDocumentInfo {
        let display_path = normalize_path_str(pdf_path);
        let file_name = pdf_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| display_path.clone());
        let (file_size_bytes, _) = file_size_and_mtime(pdf_path);

        if !pdf_path.is_file() {
            return PdfDocumentInfo {
                path: display_path,
                file_name,
                file_size_bytes,
                is_encrypted: false,
                needs_password: false,
                title: None,
                author: None,
                pages: Vec::new(),
                bookmarks: Vec::new(),
                error_message: Some("PDF file does not exist on disk.".to_string()),
            };
        }

        let zeroizing_pwd: Option<Zeroizing<String>> =
            password.filter(|s| !s.is_empty()).map(Zeroizing::new);
        let supplied_password = zeroizing_pwd.is_some();

        let res = self.with_pdfium(|pdfium| {
            let pwd_ref = zeroizing_pwd.as_ref().map(|z| z.as_str());
            match pdfium.load_pdf_from_file(pdf_path, pwd_ref) {
                Ok(doc) => {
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

                    let mut pages = Vec::with_capacity(doc.pages().len() as usize);
                    for (idx, page) in doc.pages().iter().enumerate() {
                        let width_pts = page.width().value.max(1.0);
                        let height_pts = page.height().value.max(1.0);
                        let rotation_degrees = page
                            .rotation()
                            .map(|r| r.as_degrees() as i32)
                            .unwrap_or(0);
                        pages.push(PdfPageDimension {
                            page_index: idx as u32,
                            width_pts,
                            height_pts,
                            rotation_degrees,
                        });
                    }

                    let mut visited = HashSet::new();
                    let bookmarks = extract_bookmark_level(doc.bookmarks().root(), &mut visited, 0);

                    Ok(PdfDocumentInfo {
                        path: display_path.clone(),
                        file_name: file_name.clone(),
                        file_size_bytes,
                        is_encrypted: supplied_password,
                        needs_password: false,
                        title,
                        author,
                        pages,
                        bookmarks,
                        error_message: None,
                    })
                }
                Err(PdfiumError::PdfiumLibraryInternalError(
                    PdfiumInternalError::PasswordError,
                )) => Ok(PdfDocumentInfo {
                    path: display_path.clone(),
                    file_name: file_name.clone(),
                    file_size_bytes,
                    is_encrypted: true,
                    needs_password: true,
                    title: None,
                    author: None,
                    pages: Vec::new(),
                    bookmarks: Vec::new(),
                    error_message: if supplied_password {
                        Some("Incorrect password. Please try again.".to_string())
                    } else {
                        None
                    },
                }),
                Err(err) => Ok(PdfDocumentInfo {
                    path: display_path.clone(),
                    file_name: file_name.clone(),
                    file_size_bytes,
                    is_encrypted: false,
                    needs_password: false,
                    title: None,
                    author: None,
                    pages: Vec::new(),
                    bookmarks: Vec::new(),
                    error_message: Some(format!("Unable to open PDF: {err}")),
                }),
            }
        });

        res.unwrap_or_else(|engine_err| PdfDocumentInfo {
            path: display_path,
            file_name,
            file_size_bytes,
            is_encrypted: false,
            needs_password: false,
            title: None,
            author: None,
            pages: Vec::new(),
            bookmarks: Vec::new(),
            error_message: Some(engine_err),
        })
    }

    /// Renders a single PDF page to PNG bytes at `target_width_px`.
    /// For small thumbnail renders (`<= 380 px`) of unencrypted PDFs, caches the PNG
    /// in `thumbnails_dir` (auto-pruned above 100 MB) for instant File Browser & Preview speed.
    /// Never caches encrypted PDF thumbnails to disk.
    pub fn render_page_png(
        &self,
        pdf_path: &Path,
        page_index: u32,
        target_width_px: u32,
        password: Option<String>,
        thumbnails_dir: Option<&Path>,
    ) -> Result<Vec<u8>, String> {
        if !pdf_path.is_file() {
            return Err("PDF file does not exist.".to_string());
        }

        let clamped_width = target_width_px.clamp(64, 3840);
        let zeroizing_pwd: Option<Zeroizing<String>> =
            password.filter(|s| !s.is_empty()).map(Zeroizing::new);
        let is_unencrypted_thumb = zeroizing_pwd.is_none() && clamped_width <= 380;

        let cache_file = if is_unencrypted_thumb {
            thumbnails_dir.and_then(|dir| {
                let (_, mtime) = file_size_and_mtime(pdf_path);
                let fp = compute_file_fingerprint(pdf_path).ok()?;
                let short_fp = &fp[..fp.len().min(20)];
                Some(dir.join(format!(
                    "{short_fp}_{mtime}_p{page_index}_w{clamped_width}.png"
                )))
            })
        } else {
            None
        };

        if let Some(ref cached) = cache_file {
            if cached.is_file() {
                if let Ok(bytes) = fs::read(cached) {
                    if !bytes.is_empty() {
                        return Ok(bytes);
                    }
                }
            }
        }

        let png_bytes = self.with_pdfium(|pdfium| {
            let pwd_ref = zeroizing_pwd.as_ref().map(|z| z.as_str());
            let doc = pdfium
                .load_pdf_from_file(pdf_path, pwd_ref)
                .map_err(|e| format!("Failed to load PDF for rendering: {e}"))?;

            let idx_u16 = u16::try_from(page_index)
                .map_err(|_| format!("Page index {page_index} out of bounds."))?;
            let page = doc
                .pages()
                .get(idx_u16)
                .map_err(|e| format!("Failed to load page {}: {e}", page_index + 1))?;

            let config = PdfRenderConfig::new()
                .set_target_width(clamped_width as i32)
                .set_maximum_height(6000)
                .render_form_data(true)
                .render_annotations(true)
                .use_lcd_text_rendering(false)
                .set_reverse_byte_order(true);

            let bitmap = page
                .render_with_config(&config)
                .map_err(|e| format!("Failed to render page {}: {e}", page_index + 1))?;

            let w = bitmap.width() as u32;
            let h = bitmap.height() as u32;
            let rgba = bitmap.as_rgba_bytes();

            let mut png_buf = Vec::with_capacity((w * h) as usize / 2);
            let encoder = PngEncoder::new_with_quality(
                &mut png_buf,
                CompressionType::Fast,
                FilterType::Adaptive,
            );
            encoder
                .write_image(&rgba, w, h, ColorType::Rgba8.into())
                .map_err(|e| format!("PNG encoding failed: {e}"))?;

            Ok(png_buf)
        })?;

        if let Some(ref cached) = cache_file {
            let _ = fs::write(cached, &png_bytes);
            if let Some(dir) = thumbnails_dir {
                prune_thumbnail_cache_if_needed(dir, 100 * 1024 * 1024);
            }
        }

        Ok(png_bytes)
    }

    /// Searches text across all pages of `pdf_path` (including password-unlocked PDFs in memory),
    /// returning highlight bounding boxes in top-left normalized `[0.0..1.0]` coordinates.
    pub fn search_in_document(
        &self,
        pdf_path: &Path,
        query: &str,
        password: Option<String>,
    ) -> Result<Vec<InDocSearchMatch>, String> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        if !pdf_path.is_file() {
            return Err("PDF file does not exist.".to_string());
        }

        let zeroizing_pwd: Option<Zeroizing<String>> =
            password.filter(|s| !s.is_empty()).map(Zeroizing::new);

        self.with_pdfium(|pdfium| {
            let pwd_ref = zeroizing_pwd.as_ref().map(|z| z.as_str());
            let doc = pdfium
                .load_pdf_from_file(pdf_path, pwd_ref)
                .map_err(|e| format!("Failed to open PDF for search: {e}"))?;

            let mut matches = Vec::new();
            let search_opts = PdfSearchOptions::new()
                .match_case(false)
                .match_whole_word(false);

            for (page_idx, page) in doc.pages().iter().enumerate() {
                let page_w = page.width().value.max(1.0);
                let page_h = page.height().value.max(1.0);

                let Ok(text_page) = page.text() else {
                    continue;
                };
                let Ok(search) = text_page.search(trimmed, &search_opts) else {
                    continue;
                };

                for segments in search.iter(PdfSearchDirection::SearchForward) {
                    let mut rects = Vec::new();
                    for seg in segments.iter() {
                        let b = seg.bounds();
                        let left = (b.left().value / page_w).clamp(0.0, 1.0);
                        let right = (b.right().value / page_w).clamp(0.0, 1.0);
                        // PDF points origin is bottom-left; convert to top-left CSS ratio
                        let top = (1.0 - (b.top().value / page_h)).clamp(0.0, 1.0);
                        let bottom = (1.0 - (b.bottom().value / page_h)).clamp(0.0, 1.0);

                        let width = (right - left).max(0.004);
                        let height = (bottom - top).max(0.008);
                        rects.push(NormalizedRect {
                            left,
                            top,
                            width,
                            height,
                        });
                    }

                    if !rects.is_empty() {
                        matches.push(InDocSearchMatch {
                            page_index: page_idx as u32,
                            rects,
                        });
                    }
                    if matches.len() >= 1000 {
                        return Ok(matches);
                    }
                }
            }

            Ok(matches)
        })
    }
}

fn extract_bookmark_level(
    first_node: Option<PdfBookmark<'_>>,
    visited: &mut HashSet<usize>,
    depth: usize,
) -> Vec<PdfBookmarkNode> {
    if depth > 16 {
        return Vec::new();
    }
    let mut nodes = Vec::new();
    let mut cursor = first_node;

    while let Some(bm) = cursor {
        // Guard against malformed cyclic PDF bookmark graphs
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        std::hash::Hash::hash(&bm, &mut hasher);
        let key = std::hash::Hasher::finish(&hasher) as usize;
        if !visited.insert(key) {
            break;
        }

        let title = bm
            .title()
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| "Untitled Section".to_string());

        let page_index = resolve_bookmark_page_index(&bm);
        let children = extract_bookmark_level(bm.first_child(), visited, depth + 1);

        nodes.push(PdfBookmarkNode {
            title,
            page_index,
            children,
        });

        cursor = bm.next_sibling();
    }

    nodes
}

fn resolve_bookmark_page_index(bm: &PdfBookmark<'_>) -> Option<u32> {
    if let Some(dest) = bm.destination() {
        if let Ok(idx) = dest.page_index() {
            return Some(u32::from(idx));
        }
    }
    if let Some(PdfAction::LocalDestination(local_dest)) = bm.action() {
        if let Ok(dest) = local_dest.destination() {
            if let Ok(idx) = dest.page_index() {
                return Some(u32::from(idx));
            }
        }
    }
    None
}

fn prune_thumbnail_cache_if_needed(thumbnails_dir: &Path, max_bytes: u64) {
    let Ok(entries) = fs::read_dir(thumbnails_dir) else {
        return;
    };
    let mut files: Vec<(std::path::PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let mut total_size = 0u64;

    for entry in entries.flatten() {
        let p = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                let sz = meta.len();
                total_size += sz;
                let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                files.push((p, sz, mtime));
            }
        }
    }

    if total_size <= max_bytes {
        return;
    }

    files.sort_by_key(|(_, _, mt)| *mt);
    let target = (max_bytes * 3) / 4;
    for (path, sz, _) in files {
        if total_size <= target {
            break;
        }
        if fs::remove_file(path).is_ok() {
            total_size = total_size.saturating_sub(sz);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_page_png_and_finds_ctrl_f_highlight_coordinates() {
        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");
        let pdf_path = tmp.path().join("viewer_test.pdf");
        let thumbs_dir = tmp.path().join("thumbs");
        fs::create_dir_all(&thumbs_dir).expect("thumbs");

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
                    "Hello LocalPDF High-DPI Viewer 2026",
                    font,
                    PdfPoints::new(18.0),
                )
                .map_err(|e| e.to_string())?;
                text_obj
                    .translate(PdfPoints::new(72.0), PdfPoints::new(720.0))
                    .map_err(|e| e.to_string())?;
                page.objects_mut()
                    .add_text_object(text_obj)
                    .map_err(|e| e.to_string())?;
                doc.save_to_file(&pdf_path).map_err(|e| e.to_string())?;
                Ok(())
            })
            .expect("create viewer test pdf");

        let info = engine.get_document_info(&pdf_path, None);
        assert_eq!(info.pages.len(), 1);
        assert!(!info.needs_password);

        // Render PNG and verify valid PNG magic header (\x89PNG\r\n\x1a\n)
        let png = engine
            .render_page_png(&pdf_path, 0, 320, None, Some(&thumbs_dir))
            .expect("render png");
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));

        // Verify thumbnail cache file was created on disk for unencrypted <=380px request
        let cached_count = fs::read_dir(&thumbs_dir).unwrap().count();
        assert_eq!(cached_count, 1);

        // Search in-document Ctrl+F
        let matches = engine
            .search_in_document(&pdf_path, "High-DPI", None)
            .expect("search in pdf");
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].page_index, 0);
        assert!(!matches[0].rects.is_empty());
        let r = &matches[0].rects[0];
        assert!(r.left > 0.05 && r.left < 0.9);
        assert!(r.top > 0.05 && r.top < 0.5);
    }
}
