use crate::index::db::{file_size_and_mtime, normalize_path_str};
use crate::pdf::common::{
    encode_rgba_to_png_fast, friendly_pdfium_error, zeroize_optional_password,
};
use crate::pdf::engine::PdfEngine;
use pdfium_render::prelude::*;
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::Mutex;

/// Bounded in-memory PNG cache for small page thumbnails (`<= 380px`).
/// Cleared automatically when the process exits; zero thumbnails are ever written to disk.
pub struct ThumbnailMemoryCache {
    max_entries: usize,
    max_bytes: usize,
    inner: Mutex<ThumbnailCacheInner>,
}

struct ThumbnailCacheInner {
    entries: HashMap<String, Vec<u8>>,
    order: VecDeque<String>,
    total_bytes: usize,
}

impl ThumbnailMemoryCache {
    pub fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            max_bytes: max_bytes.max(1024 * 1024),
            inner: Mutex::new(ThumbnailCacheInner {
                entries: HashMap::new(),
                order: VecDeque::new(),
                total_bytes: 0,
            }),
        }
    }

    pub fn get(&self, key: &str) -> Option<Vec<u8>> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let bytes = guard.entries.get(key)?.clone();
        if let Some(pos) = guard.order.iter().position(|k| k == key) {
            guard.order.remove(pos);
            guard.order.push_back(key.to_string());
        }
        Some(bytes)
    }

    pub fn insert(&self, key: String, bytes: Vec<u8>) {
        if bytes.is_empty() || bytes.len() > self.max_bytes {
            return;
        }
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = guard.entries.remove(&key) {
            guard.total_bytes = guard.total_bytes.saturating_sub(prev.len());
            if let Some(pos) = guard.order.iter().position(|k| k == &key) {
                guard.order.remove(pos);
            }
        }
        while guard.entries.len() >= self.max_entries
            || guard.total_bytes.saturating_add(bytes.len()) > self.max_bytes
        {
            let Some(oldest) = guard.order.pop_front() else {
                break;
            };
            if let Some(evicted) = guard.entries.remove(&oldest) {
                guard.total_bytes = guard.total_bytes.saturating_sub(evicted.len());
            }
        }
        guard.total_bytes = guard.total_bytes.saturating_add(bytes.len());
        guard.order.push_back(key.clone());
        guard.entries.insert(key, bytes);
    }

    pub fn len(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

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

/// A positioned text segment on a PDF page for native drag-selection and `Ctrl+C` copy.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfPageTextSpan {
    pub text: String,
    pub left: f32,
    pub top: f32,
    pub width: f32,
    pub height: f32,
    pub dir: &'static str,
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

        let zeroizing_pwd = zeroize_optional_password(password);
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
                        is_encrypted: supplied_password
                            || crate::pdf::editor::is_pdf_file_encrypted(pdf_path),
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
                    error_message: Some(friendly_pdfium_error(&err)),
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
    /// strictly in memory (`thumbnail_cache`) for instant File Browser & Preview speed.
    /// Never writes thumbnails to disk and never caches encrypted PDF thumbnails.
    pub fn render_page_png(
        &self,
        pdf_path: &Path,
        page_index: u32,
        target_width_px: u32,
        password: Option<String>,
        thumbnail_cache: Option<&ThumbnailMemoryCache>,
    ) -> Result<Vec<u8>, String> {
        self.render_page_png_with_overlay_mode(
            pdf_path,
            page_index,
            target_width_px,
            password,
            thumbnail_cache,
            false,
        )
    }

    pub fn render_page_png_with_overlay_mode(
        &self,
        pdf_path: &Path,
        page_index: u32,
        target_width_px: u32,
        password: Option<String>,
        thumbnail_cache: Option<&ThumbnailMemoryCache>,
        strip_overlay: bool,
    ) -> Result<Vec<u8>, String> {
        if !pdf_path.is_file() {
            return Err("PDF file does not exist.".to_string());
        }

        let clamped_width = target_width_px.clamp(64, 3840);
        let zeroizing_pwd = zeroize_optional_password(password);
        let is_unencrypted_thumb =
            !strip_overlay && zeroizing_pwd.is_none() && clamped_width <= 380;

        let cache_key = if is_unencrypted_thumb {
            thumbnail_cache.map(|_| {
                let (size, mtime) = file_size_and_mtime(pdf_path);
                let norm = normalize_path_str(pdf_path).to_ascii_lowercase();
                format!("{norm}|{size}|{mtime}|p{page_index}|w{clamped_width}")
            })
        } else {
            None
        };

        if let (Some(cache), Some(ref key)) = (thumbnail_cache, &cache_key) {
            if let Some(bytes) = cache.get(key) {
                return Ok(bytes);
            }
        }

        let stripped_bytes = if strip_overlay && zeroizing_pwd.is_none() {
            self.get_cached_stripped_overlay_bytes(pdf_path)
        } else {
            None
        };

        // Keep PDFium lock strictly around rasterization; encode PNG off-lock!
        let (rgba, w, h) = self.with_pdfium(|pdfium| {
            let pwd_ref = zeroizing_pwd.as_ref().map(|z| z.as_str());
            let doc = if let Some(ref clean_bytes) = stripped_bytes {
                pdfium
                    .load_pdf_from_byte_slice(clean_bytes.as_slice(), None)
                    .map_err(|e| friendly_pdfium_error(&e))?
            } else {
                pdfium
                    .load_pdf_from_file(pdf_path, pwd_ref)
                    .map_err(|e| friendly_pdfium_error(&e))?
            };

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
            Ok((bitmap.as_rgba_bytes(), w, h))
        })?;

        let png_bytes = encode_rgba_to_png_fast(&rgba, w, h)?;

        if let (Some(cache), Some(key)) = (thumbnail_cache, cache_key) {
            cache.insert(key, png_bytes.clone());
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
        self.search_in_document_with_options(pdf_path, query, password, false, false)
    }

    pub fn search_in_document_with_options(
        &self,
        pdf_path: &Path,
        query: &str,
        password: Option<String>,
        match_case: bool,
        whole_word: bool,
    ) -> Result<Vec<InDocSearchMatch>, String> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        if !pdf_path.is_file() {
            return Err("PDF file does not exist.".to_string());
        }

        let norm_query = crate::pdf::rtl_shaping::normalize_for_search(trimmed, !match_case);
        let query_chars: Vec<char> = norm_query.chars().collect();
        if query_chars.is_empty() {
            return Ok(Vec::new());
        }
        let rev_queries: Vec<Vec<char>> =
            crate::pdf::rtl_shaping::visual_reversed_arabic_queries(&norm_query)
                .into_iter()
                .map(|s| s.chars().collect())
                .collect();

        let zeroizing_pwd = zeroize_optional_password(password);

        self.with_pdfium(|pdfium| {
            let pwd_ref = zeroizing_pwd.as_ref().map(|z| z.as_str());
            let doc = pdfium
                .load_pdf_from_file(pdf_path, pwd_ref)
                .map_err(|e| friendly_pdfium_error(&e))?;

            let mut matches = Vec::new();

            for (page_idx, page) in doc.pages().iter().enumerate() {
                let page_w = page.width().value.max(1.0);
                let page_h = page.height().value.max(1.0);

                let Ok(text_page) = page.text() else {
                    continue;
                };

                let text_chars = text_page.chars();
                let mut raw_chars: Vec<(usize, char)> = Vec::new();
                for (i, ch) in text_chars.iter().enumerate() {
                    if let Some(c) = ch.unicode_char() {
                        raw_chars.push((i, c));
                    }
                }
                if raw_chars.is_empty() {
                    continue;
                }

                let (norm_page, src_indices) =
                    crate::pdf::rtl_shaping::normalize_indexed_chars_for_search(
                        &raw_chars,
                        !match_case,
                    );
                if norm_page.is_empty() {
                    continue;
                }

                let mut matched_ranges: Vec<(usize, usize)> = Vec::new();
                collect_normalized_matches(
                    &norm_page,
                    &query_chars,
                    whole_word,
                    &mut matched_ranges,
                );
                for rev_q in &rev_queries {
                    let mut rev_ranges = Vec::new();
                    collect_normalized_matches(&norm_page, rev_q, whole_word, &mut rev_ranges);
                    for (rs, re) in rev_ranges {
                        let overlaps = matched_ranges
                            .iter()
                            .any(|&(s, e)| rs < e && s < re);
                        if !overlaps {
                            matched_ranges.push((rs, re));
                        }
                    }
                }
                if !rev_queries.is_empty() {
                    matched_ranges.sort_unstable_by_key(|&(s, _)| s);
                }

                for (start, end) in matched_ranges {
                    let mut raw_boxes: Vec<(f32, f32, f32, f32)> = Vec::new();
                    let mut last_src_idx: Option<usize> = None;

                    for &src_idx in &src_indices[start..end] {
                        if last_src_idx == Some(src_idx) {
                            continue;
                        }
                        last_src_idx = Some(src_idx);

                        let Ok(ch) = text_chars.get(src_idx) else {
                            continue;
                        };
                        if ch.unicode_char().map(|c| c.is_whitespace()).unwrap_or(true) {
                            continue;
                        }
                        let bounds_res = ch.loose_bounds().or_else(|_| ch.tight_bounds());
                        let Ok(b) = bounds_res else {
                            continue;
                        };
                        let left = (b.left().value / page_w).clamp(0.0, 1.0);
                        let right = (b.right().value / page_w).clamp(0.0, 1.0);
                        let top = (1.0 - (b.top().value / page_h)).clamp(0.0, 1.0);
                        let bottom = (1.0 - (b.bottom().value / page_h)).clamp(0.0, 1.0);
                        if right > left && bottom > top {
                            raw_boxes.push((left, top, right, bottom));
                        }
                    }

                    let rects = merge_line_highlight_boxes(&raw_boxes);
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

    /// Extracts positioned text spans for a single page in top-left normalized `[0.0..1.0]`
    /// coordinates so the Viewer can render a transparent selectable HTML text layer.
    pub fn extract_page_text_spans(
        &self,
        pdf_path: &Path,
        page_index: u32,
        password: Option<String>,
    ) -> Result<Vec<PdfPageTextSpan>, String> {
        if !pdf_path.is_file() {
            return Err("PDF file does not exist.".to_string());
        }

        let zeroizing_pwd = zeroize_optional_password(password);

        self.with_pdfium(|pdfium| {
            let pwd_ref = zeroizing_pwd.as_ref().map(|z| z.as_str());
            let doc = pdfium
                .load_pdf_from_file(pdf_path, pwd_ref)
                .map_err(|e| friendly_pdfium_error(&e))?;

            let idx_u16 = u16::try_from(page_index)
                .map_err(|_| format!("Page index {page_index} out of bounds."))?;
            let page = doc
                .pages()
                .get(idx_u16)
                .map_err(|e| format!("Failed to load page {}: {e}", page_index + 1))?;

            let page_w = page.width().value.max(1.0);
            let page_h = page.height().value.max(1.0);

            let Ok(text_page) = page.text() else {
                return Ok(Vec::new());
            };

            let mut spans = Vec::new();
            for segment in text_page.segments().iter() {
                let raw_text = segment.text();
                if raw_text.trim().is_empty() {
                    continue;
                }
                let b = segment.bounds();
                let left = (b.left().value / page_w).clamp(0.0, 1.0);
                let right = (b.right().value / page_w).clamp(0.0, 1.0);
                let top = (1.0 - (b.top().value / page_h)).clamp(0.0, 1.0);
                let bottom = (1.0 - (b.bottom().value / page_h)).clamp(0.0, 1.0);

                let width = (right - left).max(0.002);
                let height = (bottom - top).max(0.006);
                let dir = if crate::pdf::rtl_shaping::contains_rtl_script(&raw_text) {
                    "rtl"
                } else {
                    "ltr"
                };

                spans.push(PdfPageTextSpan {
                    text: raw_text,
                    left,
                    top,
                    width,
                    height,
                    dir,
                });
            }

            Ok(spans)
        })
    }
}

fn collect_normalized_matches(
    haystack: &[char],
    needle: &[char],
    whole_word: bool,
    out: &mut Vec<(usize, usize)>,
) {
    let n_len = needle.len();
    if n_len == 0 || haystack.len() < n_len {
        return;
    }
    let mut i = 0;
    while i + n_len <= haystack.len() {
        if &haystack[i..i + n_len] == needle {
            let valid_word = if whole_word {
                let left_ok = i == 0 || !haystack[i - 1].is_alphanumeric();
                let right_ok =
                    i + n_len == haystack.len() || !haystack[i + n_len].is_alphanumeric();
                left_ok && right_ok
            } else {
                true
            };
            if valid_word {
                out.push((i, i + n_len));
                i += n_len;
                continue;
            }
        }
        i += 1;
    }
}

/// Merges per-character bounding boxes `(left, top, right, bottom)` belonging to the same line
/// (works for both LTR and RTL character order) into clean word/line highlight rectangles.
fn merge_line_highlight_boxes(boxes: &[(f32, f32, f32, f32)]) -> Vec<NormalizedRect> {
    if boxes.is_empty() {
        return Vec::new();
    }
    let mut merged: Vec<(f32, f32, f32, f32)> = Vec::new();

    for &(l, t, r, b) in boxes {
        if let Some(last) = merged.last_mut() {
            let cur_h = (last.3 - last.1).max(0.004);
            let h = (b - t).max(0.004);
            let same_line =
                ((last.1 + last.3) * 0.5 - (t + b) * 0.5).abs() <= cur_h.max(h) * 0.75;
            let horiz_gap = if l > last.2 {
                l - last.2
            } else if last.0 > r {
                last.0 - r
            } else {
                0.0
            };

            if same_line && horiz_gap <= 0.15 {
                last.0 = last.0.min(l);
                last.1 = last.1.min(t);
                last.2 = last.2.max(r);
                last.3 = last.3.max(b);
                continue;
            }
        }
        merged.push((l, t, r, b));
    }

    merged
        .into_iter()
        .map(|(l, t, r, b)| NormalizedRect {
            left: l,
            top: t,
            width: (r - l).max(0.004),
            height: (b - t).max(0.008),
        })
        .collect()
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_page_png_and_finds_ctrl_f_highlight_coordinates() {
        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");
        let pdf_path = tmp.path().join("viewer_test.pdf");
        let thumb_cache = ThumbnailMemoryCache::new(64, 16 * 1024 * 1024);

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
            .render_page_png(&pdf_path, 0, 320, None, Some(&thumb_cache))
            .expect("render png");
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));

        // Verify thumbnail was cached strictly in memory (1 entry, zero files written to disk)
        assert_eq!(thumb_cache.len(), 1);
        let png_cached = engine
            .render_page_png(&pdf_path, 0, 320, None, Some(&thumb_cache))
            .expect("render cached png");
        assert_eq!(png_cached, png);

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

        // Verify case-sensitive and whole-word search options
        assert_eq!(
            engine
                .search_in_document_with_options(&pdf_path, "high-dpi", None, true, false)
                .expect("case-sensitive search")
                .len(),
            0
        );
        assert_eq!(
            engine
                .search_in_document_with_options(&pdf_path, "Local", None, false, true)
                .expect("whole-word partial search")
                .len(),
            0
        );
        assert_eq!(
            engine
                .search_in_document_with_options(&pdf_path, "LocalPDF", None, true, true)
                .expect("exact case+word search")
                .len(),
            1
        );

        // Verify normalized text-span extraction for native Viewer text selection
        let spans = engine
            .extract_page_text_spans(&pdf_path, 0, None)
            .expect("extract page text spans");
        assert!(!spans.is_empty());
        assert!(spans.iter().any(|s| s.text.contains("LocalPDF")));
        assert!(spans.iter().all(|s| s.width > 0.0 && s.height > 0.0 && s.dir == "ltr"));
    }
}
