use crate::pdf::engine::PdfEngine;
use crate::pdf::viewer::NormalizedRect;
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditableTextSpan {
    pub object_index: u32,
    pub text: String,
    pub rect: NormalizedRect,
    pub baseline_x_pts: f32,
    pub baseline_y_pts: f32,
    pub font_size_pts: f32,
    pub color_hex: String,
    pub font_name: String,
    pub is_bold: bool,
    pub is_italic: bool,
    pub is_serif: bool,
    pub is_monospace: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageEditableTextReport {
    pub page_index: u32,
    pub is_scanned_image_page: bool,
    pub spans: Vec<EditableTextSpan>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InPlaceTextEditOp {
    pub page_index: u32,
    pub object_index: u32,
    pub original_text: String,
    pub new_text: String,
    pub color_hex: Option<String>,
    pub font_size_pts: Option<f32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FontFamilyCategory {
    CalibriLike,
    Sans,
    Serif,
    Mono,
}

impl FontFamilyCategory {
    pub fn from_font_name(name: &str, is_serif: bool, is_mono: bool) -> Self {
        let lower = name.to_ascii_lowercase();
        if is_mono
            || lower.contains("courier")
            || lower.contains("consola")
            || lower.contains("mono")
            || lower.contains("cousine")
            || lower.contains("code")
        {
            Self::Mono
        } else if is_serif
            || lower.contains("times")
            || lower.contains("georgia")
            || lower.contains("cambria")
            || lower.contains("garamond")
            || lower.contains("tinos")
            || lower.contains("serif")
        {
            Self::Serif
        } else if lower.contains("calibri") || lower.contains("carlito") || lower.contains("segoe") {
            Self::CalibriLike
        } else {
            Self::Sans
        }
    }

    pub fn from_ui_family(ui_name: &str) -> Self {
        match ui_name.to_ascii_lowercase().as_str() {
            "serif" | "times" => Self::Serif,
            "mono" | "monospace" | "courier" => Self::Mono,
            "calibri" | "carlito" => Self::CalibriLike,
            _ => Self::Sans,
        }
    }
}

/// Strips 6-uppercase-letter PDF subset prefix tags like `"BCDFEE+Calibri-Bold"` -> `"Calibri-Bold"`.
pub fn strip_subset_font_prefix(raw_name: &str) -> String {
    if let Some((prefix, rest)) = raw_name.split_once('+') {
        if prefix.len() == 6 && prefix.chars().all(|c| c.is_ascii_uppercase()) && !rest.is_empty() {
            return rest.to_string();
        }
    }
    raw_name.to_string()
}

pub fn parse_hex_color(hex: &str) -> PdfColor {
    let clean = hex.trim().trim_start_matches('#');
    if clean.len() == 6 {
        if let (Ok(r), Ok(g), Ok(b)) = (
            u8::from_str_radix(&clean[0..2], 16),
            u8::from_str_radix(&clean[2..4], 16),
            u8::from_str_radix(&clean[4..6], 16),
        ) {
            return PdfColor::new(r, g, b, 255);
        }
    }
    PdfColor::new(17, 24, 39, 255)
}

pub fn color_to_hex(c: PdfColor) -> String {
    format!("#{:02X}{:02X}{:02X}", c.red(), c.green(), c.blue())
}

/// Inspects all top-level editable `FPDF_PAGEOBJ_TEXT` spans on `page_index` and detects
/// whether the page is a scanned raster image without digital text objects.
pub fn inspect_page_editable_text(
    pdf_engine: &PdfEngine,
    pdf_path: &Path,
    page_index: u32,
    password: Option<String>,
) -> Result<PageEditableTextReport, String> {
    if !pdf_path.is_file() {
        return Err("PDF file does not exist.".to_string());
    }
    let zero_pwd: Option<Zeroizing<String>> =
        password.filter(|s| !s.is_empty()).map(Zeroizing::new);

    pdf_engine.with_pdfium(|pdfium| {
        let pwd_ref = zero_pwd.as_ref().map(|z| z.as_str());
        let doc = pdfium
            .load_pdf_from_file(pdf_path, pwd_ref)
            .map_err(|e| format!("Failed to load PDF: {e}"))?;
        let idx_u16 =
            u16::try_from(page_index).map_err(|_| "Page index out of bounds.".to_string())?;
        let page = doc
            .pages()
            .get(idx_u16)
            .map_err(|e| format!("Failed loading page {}: {e}", page_index + 1))?;

        let page_w = page.width().value.max(1.0);
        let page_h = page.height().value.max(1.0);
        let page_area = page_w * page_h;

        let mut spans = Vec::new();
        let mut max_image_area_ratio = 0.0f32;

        for (obj_idx, obj) in page.objects().iter().enumerate() {
            if let Some(text_obj) = obj.as_text_object() {
                let txt = text_obj.text();
                if txt.trim().is_empty() {
                    continue;
                }
                let Ok(b) = obj.bounds() else {
                    continue;
                };

                let left = (b.left().value / page_w).clamp(0.0, 1.0);
                let right = (b.right().value / page_w).clamp(0.0, 1.0);
                let top = (1.0 - (b.top().value / page_h)).clamp(0.0, 1.0);
                let bottom = (1.0 - (b.bottom().value / page_h)).clamp(0.0, 1.0);

                let width = (right - left).max(0.008);
                let height = (bottom - top).max(0.010);

                let (baseline_x_pts, baseline_y_pts) = obj
                    .matrix()
                    .map(|m| (m.e(), m.f()))
                    .unwrap_or((b.left().value, b.bottom().value));

                let font_size_pts = text_obj.scaled_font_size().value.clamp(5.0, 144.0);
                let fill = obj
                    .fill_color()
                    .unwrap_or_else(|_| PdfColor::new(0, 0, 0, 255));

                let font = text_obj.font();
                let raw_name = {
                    let n = font.name();
                    if n.trim().is_empty() {
                        font.family()
                    } else {
                        n
                    }
                };
                let clean_font_name = strip_subset_font_prefix(&raw_name);
                let lower_font = clean_font_name.to_ascii_lowercase();

                let is_bold = matches!(
                    font.weight(),
                    Ok(PdfFontWeight::Weight600
                        | PdfFontWeight::Weight700Bold
                        | PdfFontWeight::Weight800
                        | PdfFontWeight::Weight900)
                ) || lower_font.contains("bold")
                    || lower_font.ends_with("bd");

                let is_italic = font.is_italic()
                    || lower_font.contains("italic")
                    || lower_font.contains("oblique");

                let is_serif = font.is_serif();
                let is_monospace = font.is_fixed_pitch();

                spans.push(EditableTextSpan {
                    object_index: obj_idx as u32,
                    text: txt,
                    rect: NormalizedRect {
                        left,
                        top,
                        width,
                        height,
                    },
                    baseline_x_pts,
                    baseline_y_pts,
                    font_size_pts,
                    color_hex: color_to_hex(fill),
                    font_name: clean_font_name,
                    is_bold,
                    is_italic,
                    is_serif,
                    is_monospace,
                });
            } else if obj.as_image_object().is_some() {
                if let Ok(b) = obj.bounds() {
                    let area = b.width().value.abs() * b.height().value.abs();
                    max_image_area_ratio = max_image_area_ratio.max(area / page_area);
                }
            }
        }

        let is_scanned_image_page = spans.is_empty() && max_image_area_ratio > 0.30;

        Ok(PageEditableTextReport {
            page_index,
            is_scanned_image_page,
            spans,
        })
    })
}

/// Samples the median background RGB color (`#RRGGBB`) along the outer perimeter of `rect`
/// on `page_index` so **Cover & Text** masks blend invisibly into white or tinted scanned paper.
pub fn sample_region_background_hex(
    pdf_engine: &PdfEngine,
    pdf_path: &Path,
    page_index: u32,
    rect: NormalizedRect,
    password: Option<String>,
) -> Result<String, String> {
    let zero_pwd: Option<Zeroizing<String>> =
        password.filter(|s| !s.is_empty()).map(Zeroizing::new);

    pdf_engine.with_pdfium(|pdfium| {
        let pwd_ref = zero_pwd.as_ref().map(|z| z.as_str());
        let doc = pdfium
            .load_pdf_from_file(pdf_path, pwd_ref)
            .map_err(|e| format!("Failed opening PDF for sampling: {e}"))?;
        let idx_u16 =
            u16::try_from(page_index).map_err(|_| "Page index out of bounds".to_string())?;
        let page = doc
            .pages()
            .get(idx_u16)
            .map_err(|e| format!("Failed loading page: {e}"))?;

        let bitmap = page
            .render_with_config(
                &PdfRenderConfig::new()
                    .set_target_width(520)
                    .set_reverse_byte_order(true),
            )
            .map_err(|e| format!("Render sample failed: {e}"))?;

        let w = bitmap.width().max(1) as usize;
        let h = bitmap.height().max(1) as usize;
        let rgba = bitmap.as_rgba_bytes();

        let x0 = ((rect.left * w as f32).floor() as isize - 2).clamp(0, (w - 1) as isize) as usize;
        let y0 = ((rect.top * h as f32).floor() as isize - 2).clamp(0, (h - 1) as isize) as usize;
        let x1 = (((rect.left + rect.width) * w as f32).ceil() as isize + 2)
            .clamp(0, (w - 1) as isize) as usize;
        let y1 = (((rect.top + rect.height) * h as f32).ceil() as isize + 2)
            .clamp(0, (h - 1) as isize) as usize;

        let mut rs = Vec::new();
        let mut gs = Vec::new();
        let mut bs = Vec::new();

        let mut push_px = |px: usize, py: usize| {
            let offset = (py * w + px) * 4;
            if offset + 3 < rgba.len() {
                rs.push(rgba[offset]);
                gs.push(rgba[offset + 1]);
                bs.push(rgba[offset + 2]);
            }
        };

        for x in x0..=x1 {
            push_px(x, y0);
            push_px(x, y1);
        }
        for y in y0..=y1 {
            push_px(x0, y);
            push_px(x1, y);
        }

        if rs.is_empty() {
            return Ok("#FFFFFF".to_string());
        }
        rs.sort_unstable();
        gs.sort_unstable();
        bs.sort_unstable();
        let mid = rs.len() / 2;
        Ok(format!("#{:02X}{:02X}{:02X}", rs[mid], gs[mid], bs[mid]))
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct FontCacheKey {
    category: FontFamilyCategory,
    bold: bool,
    italic: bool,
    cid_unicode: bool,
}

/// Resolves and embeds a TrueType fallback font (from `C:\Windows\Fonts\` or bundled
/// `resources/fonts/` OFL files, with PDF built-in base-14 safety net).
pub struct FallbackFontLoader {
    bundled_dir: Option<PathBuf>,
    raw_ttf_cache: HashMap<FontCacheKey, Vec<u8>>,
    doc_tokens: HashMap<FontCacheKey, PdfFontToken>,
}

impl FallbackFontLoader {
    pub fn new(bundled_dir: Option<PathBuf>) -> Self {
        Self {
            bundled_dir,
            raw_ttf_cache: HashMap::new(),
            doc_tokens: HashMap::new(),
        }
    }

    pub fn resolve_font<'a>(
        &mut self,
        doc: &mut PdfDocument<'a>,
        category: FontFamilyCategory,
        bold: bool,
        italic: bool,
        text_to_render: &str,
    ) -> PdfFontToken {
        let cid_unicode = text_to_render.chars().any(|c| (c as u32) > 0xFF);
        let key = FontCacheKey {
            category,
            bold,
            italic,
            cid_unicode,
        };
        if let Some(&tok) = self.doc_tokens.get(&key) {
            return tok;
        }

        if let Some(ttf_bytes) = self.get_or_read_ttf_bytes(category, bold, italic, cid_unicode) {
            if let Ok(tok) = doc
                .fonts_mut()
                .load_true_type_from_bytes(&ttf_bytes, cid_unicode)
            {
                self.doc_tokens.insert(key, tok);
                return tok;
            }
        }

        // Built-in PDF Base-14 safety fallback
        let builtin = match (category, bold, italic) {
            (FontFamilyCategory::Serif, true, true) => PdfFontBuiltin::TimesBoldItalic,
            (FontFamilyCategory::Serif, true, false) => PdfFontBuiltin::TimesBold,
            (FontFamilyCategory::Serif, false, true) => PdfFontBuiltin::TimesItalic,
            (FontFamilyCategory::Serif, false, false) => PdfFontBuiltin::TimesRoman,
            (FontFamilyCategory::Mono, true, true) => PdfFontBuiltin::CourierBoldOblique,
            (FontFamilyCategory::Mono, true, false) => PdfFontBuiltin::CourierBold,
            (FontFamilyCategory::Mono, false, true) => PdfFontBuiltin::CourierOblique,
            (FontFamilyCategory::Mono, false, false) => PdfFontBuiltin::Courier,
            (_, true, true) => PdfFontBuiltin::HelveticaBoldOblique,
            (_, true, false) => PdfFontBuiltin::HelveticaBold,
            (_, false, true) => PdfFontBuiltin::HelveticaOblique,
            (_, false, false) => PdfFontBuiltin::Helvetica,
        };
        let tok = doc.fonts_mut().new_built_in(builtin);
        self.doc_tokens.insert(key, tok);
        tok
    }

    fn get_or_read_ttf_bytes(
        &mut self,
        category: FontFamilyCategory,
        bold: bool,
        italic: bool,
        cid_unicode: bool,
    ) -> Option<Vec<u8>> {
        let cache_key = FontCacheKey {
            category,
            bold,
            italic,
            cid_unicode,
        };
        if let Some(bytes) = self.raw_ttf_cache.get(&cache_key) {
            return Some(bytes.clone());
        }

        let win_fonts = PathBuf::from(r"C:\Windows\Fonts");
        let win_candidates: &[&str] = match (category, bold, italic) {
            (FontFamilyCategory::CalibriLike, true, true) => &["calibriz.ttf", "calibrib.ttf"],
            (FontFamilyCategory::CalibriLike, true, false) => &["calibrib.ttf", "segoeuib.ttf"],
            (FontFamilyCategory::CalibriLike, false, true) => &["calibrii.ttf", "calibri.ttf"],
            (FontFamilyCategory::CalibriLike, false, false) => &["calibri.ttf", "segoeui.ttf"],

            (FontFamilyCategory::Sans, true, true) => &["arialbi.ttf", "arialbd.ttf"],
            (FontFamilyCategory::Sans, true, false) => &["arialbd.ttf", "segoeuib.ttf"],
            (FontFamilyCategory::Sans, false, true) => &["ariali.ttf", "arial.ttf"],
            (FontFamilyCategory::Sans, false, false) => &["arial.ttf", "segoeui.ttf"],

            (FontFamilyCategory::Serif, true, true) => &["timesbi.ttf", "timesbd.ttf"],
            (FontFamilyCategory::Serif, true, false) => &["timesbd.ttf", "georgiab.ttf"],
            (FontFamilyCategory::Serif, false, true) => &["timesi.ttf", "times.ttf"],
            (FontFamilyCategory::Serif, false, false) => &["times.ttf", "georgia.ttf"],

            (FontFamilyCategory::Mono, true, _) => &["consolab.ttf", "courbd.ttf"],
            (FontFamilyCategory::Mono, false, _) => &["consola.ttf", "cour.ttf"],
        };

        let bundled_candidates: &[&str] = match (category, bold, italic) {
            (FontFamilyCategory::CalibriLike, true, true) => &["Carlito-BoldItalic.ttf"],
            (FontFamilyCategory::CalibriLike, true, false) => &["Carlito-Bold.ttf"],
            (FontFamilyCategory::CalibriLike, false, true) => &["Carlito-Italic.ttf"],
            (FontFamilyCategory::CalibriLike, false, false) => &["Carlito-Regular.ttf"],

            (FontFamilyCategory::Sans, true, true) => &["Carlito-BoldItalic.ttf", "Arimo.ttf"],
            (FontFamilyCategory::Sans, true, false) => &["Carlito-Bold.ttf", "Arimo.ttf"],
            (FontFamilyCategory::Sans, false, true) => &["Carlito-Italic.ttf", "Arimo.ttf"],
            (FontFamilyCategory::Sans, false, false) => &["Arimo.ttf", "Carlito-Regular.ttf"],

            (FontFamilyCategory::Serif, true, _) => &["Tinos-Bold.ttf", "Tinos-Regular.ttf"],
            (FontFamilyCategory::Serif, false, _) => &["Tinos-Regular.ttf"],

            (FontFamilyCategory::Mono, true, _) => &["Cousine-Bold.ttf", "Cousine-Regular.ttf"],
            (FontFamilyCategory::Mono, false, _) => &["Cousine-Regular.ttf"],
        };

        // Note: Windows `calibri*.ttf` aliases U+002D ('-') with U+00AD (Soft Hyphen) on the same
        // TrueType glyph ID, causing PDFium's CID `/ToUnicode` reverse map to drop ASCII hyphens.
        // Preferring bundled metric-identical `Carlito-*.ttf` when `cid_unicode == true` preserves
        // exact Calibri metrics AND clean 1-to-1 `/ToUnicode` hyphen searchability.
        let mut paths_to_try: Vec<PathBuf> = Vec::new();
        if cid_unicode && category == FontFamilyCategory::CalibriLike {
            if let Some(ref bdir) = self.bundled_dir {
                for name in bundled_candidates {
                    paths_to_try.push(bdir.join(name));
                }
            }
        }
        paths_to_try.extend(win_candidates.iter().map(|name| win_fonts.join(name)));
        if let Some(ref bdir) = self.bundled_dir {
            for name in bundled_candidates {
                paths_to_try.push(bdir.join(name));
            }
        }

        for candidate in paths_to_try {
            if candidate.is_file() {
                if let Ok(bytes) = fs::read(&candidate) {
                    if bytes.len() > 1024 {
                        self.raw_ttf_cache.insert(cache_key, bytes.clone());
                        return Some(bytes);
                    }
                }
            }
        }
        None
    }
}

/// Applies all `InPlaceTextEditOp` mutations onto `doc`, processing objects per page in
/// descending `object_index` order so index removals never shift earlier indices on the same page.
///
/// NOTE on `pdfium-render 0.8.37` object removal safety:
/// Dropping an unowned `PdfPageObject` enum returned by `remove_object_at_index` triggers a
/// double-free in `pdfium-render 0.8.37` (`Drop` on `PdfPageObject` AND `Drop` on the inner
/// `PdfPageTextObject` both invoke `FPDFPageObj_Destroy`). To avoid any double-free or leak in
/// 100% safe Rust, removed objects are parked onto a temporary scratch page inside `doc` (keeping
/// `ownership.is_owned() == true`) and freed cleanly once by PDFium via `scratch_page.delete()`.
pub fn apply_in_place_text_edits<'a>(
    doc: &mut PdfDocument<'a>,
    edits: &[InPlaceTextEditOp],
    font_loader: &mut FallbackFontLoader,
) -> Result<(), String> {
    if edits.is_empty() {
        return Ok(());
    }

    let mut scratch_page_idx: Option<u16> = None;

    let mut park_removed_object =
        |doc: &mut PdfDocument<'a>, removed: PdfPageObject<'a>| -> Result<(), String> {
            let s_idx = match scratch_page_idx {
                Some(idx) => idx,
                None => {
                    let idx = doc.pages().len();
                    let _ = doc
                        .pages_mut()
                        .create_page_at_end(PdfPagePaperSize::a4())
                        .map_err(|e| format!("Failed creating scratch page: {e}"))?;
                    scratch_page_idx = Some(idx);
                    idx
                }
            };
            let mut sp = doc
                .pages_mut()
                .get(s_idx)
                .map_err(|e| format!("Failed accessing scratch page: {e}"))?;
            let _ = sp
                .objects_mut()
                .add_object(removed)
                .map_err(|e| format!("Failed parking removed object: {e}"))?;
            Ok(())
        };

    let mut by_page: HashMap<u32, Vec<&InPlaceTextEditOp>> = HashMap::new();
    for op in edits {
        by_page.entry(op.page_index).or_default().push(op);
    }

    for (page_idx, mut page_ops) in by_page {
        // Sort descending by object_index so removing/replacing never shifts lower indices!
        page_ops.sort_by(|a, b| b.object_index.cmp(&a.object_index));

        let page_u16 =
            u16::try_from(page_idx).map_err(|_| format!("Page index {page_idx} overflow"))?;

        for op in page_ops {
            let trimmed_new = op.new_text.trim();
            let obj_idx = op.object_index as usize;

            // Case 1: User cleared the text span -> delete text object cleanly from content stream
            if trimmed_new.is_empty() {
                let maybe_removed = {
                    let mut page = doc
                        .pages_mut()
                        .get(page_u16)
                        .map_err(|e| format!("Failed opening page {}: {e}", page_idx + 1))?;
                    if obj_idx < page.objects().len() {
                        page.objects_mut().remove_object_at_index(obj_idx).ok()
                    } else {
                        None
                    }
                };
                if let Some(removed) = maybe_removed {
                    park_removed_object(doc, removed)?;
                }
                continue;
            }

            // Inspect original object traits before deciding direct set_text vs TrueType fallback
            let inspected = {
                let mut page = doc
                    .pages_mut()
                    .get(page_u16)
                    .map_err(|e| format!("Failed opening page {}: {e}", page_idx + 1))?;
                if obj_idx >= page.objects().len() {
                    continue;
                }
                let mut target_obj = page
                    .objects_mut()
                    .get(obj_idx)
                    .map_err(|e| format!("Failed getting text object {obj_idx}: {e}"))?;

                let (
                    orig_fill,
                    orig_scaled_size,
                    bx,
                    by,
                    category,
                    is_bold,
                    is_italic,
                    is_built_in,
                ) = {
                    let Some(text_obj) = target_obj.as_text_object() else {
                        continue;
                    };

                    let orig_fill = target_obj
                        .fill_color()
                        .unwrap_or_else(|_| PdfColor::new(0, 0, 0, 255));
                    let orig_scaled_size = text_obj.scaled_font_size().value.clamp(5.0, 144.0);

                    let (bx, by) = target_obj
                        .matrix()
                        .map(|m| (m.e(), m.f()))
                        .unwrap_or_else(|_| {
                            target_obj
                                .bounds()
                                .map(|b| (b.left().value, b.bottom().value))
                                .unwrap_or((72.0, 72.0))
                        });

                    let font = text_obj.font();
                    let raw_name = {
                        let n = font.name();
                        if n.trim().is_empty() {
                            font.family()
                        } else {
                            n
                        }
                    };
                    let clean_name = strip_subset_font_prefix(&raw_name);
                    let lower = clean_name.to_ascii_lowercase();
                    let is_bold = matches!(
                        font.weight(),
                        Ok(PdfFontWeight::Weight600
                            | PdfFontWeight::Weight700Bold
                            | PdfFontWeight::Weight800
                            | PdfFontWeight::Weight900)
                    ) || lower.contains("bold");
                    let is_italic =
                        font.is_italic() || lower.contains("italic") || lower.contains("oblique");
                    let category = FontFamilyCategory::from_font_name(
                        &clean_name,
                        font.is_serif(),
                        font.is_fixed_pitch(),
                    );
                    let is_built_in = font.is_built_in();
                    (
                        orig_fill,
                        orig_scaled_size,
                        bx,
                        by,
                        category,
                        is_bold,
                        is_italic,
                        is_built_in,
                    )
                };

                let desired_fill = op
                    .color_hex
                    .as_deref()
                    .map(parse_hex_color)
                    .unwrap_or(orig_fill);
                let desired_size = op.font_size_pts.unwrap_or(orig_scaled_size);
                let size_changed = (desired_size - orig_scaled_size).abs() > 0.25;

                // Can we safely reuse the existing embedded font directly?
                let all_chars_known = is_built_in
                    || op
                        .new_text
                        .chars()
                        .filter(|c| !c.is_whitespace())
                        .all(|c| op.original_text.contains(c));

                if all_chars_known && !size_changed {
                    let updated_ok = target_obj
                        .as_text_object_mut()
                        .and_then(|mut_txt| mut_txt.set_text(&op.new_text).ok())
                        .is_some();
                    if updated_ok {
                        let _ = target_obj.set_fill_color(desired_fill);
                        None
                    } else {
                        Some((category, is_bold, is_italic, desired_size, desired_fill, bx, by))
                    }
                } else {
                    Some((category, is_bold, is_italic, desired_size, desired_fill, bx, by))
                }
            };

            // Stage 2: Load matched Windows / bundled OFL TrueType subset font and replace object
            if let Some((category, is_bold, is_italic, desired_size, desired_fill, bx, by)) =
                inspected
            {
                let font_tok =
                    font_loader.resolve_font(doc, category, is_bold, is_italic, &op.new_text);

                let mut replacement = PdfPageTextObject::new(
                    doc,
                    &op.new_text,
                    font_tok,
                    PdfPoints::new(desired_size),
                )
                .map_err(|e| format!("Failed creating replacement text object: {e}"))?;

                let _ = replacement.set_fill_color(desired_fill);
                replacement
                    .translate(PdfPoints::new(bx), PdfPoints::new(by))
                    .map_err(|e| format!("Failed positioning replacement text: {e}"))?;

                let maybe_removed = {
                    let mut page = doc
                        .pages_mut()
                        .get(page_u16)
                        .map_err(|e| format!("Failed reopening page {}: {e}", page_idx + 1))?;
                    let removed = page.objects_mut().remove_object_at_index(obj_idx).ok();
                    page.objects_mut()
                        .add_text_object(replacement)
                        .map_err(|e| format!("Failed inserting replacement text object: {e}"))?;
                    removed
                };
                if let Some(removed) = maybe_removed {
                    park_removed_object(doc, removed)?;
                }
            }
        }
    }

    if let Some(s_idx) = scratch_page_idx {
        let sp = doc
            .pages_mut()
            .get(s_idx)
            .map_err(|e| format!("Failed opening scratch page for cleanup: {e}"))?;
        sp.delete()
            .map_err(|e| format!("Failed deleting scratch page: {e}"))?;
    }

    Ok(())
}
