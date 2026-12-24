use crate::pdf::common::zeroize_optional_password;
use crate::pdf::engine::PdfEngine;
use crate::pdf::rtl_shaping::contains_rtl_script;
use crate::pdf::viewer::NormalizedRect;
use pdfium_render::prelude::*;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FontFamilyCategory {
    CalibriLike,
    Sans,
    Serif,
    Mono,
}

impl FontFamilyCategory {
    pub fn from_ui_family(ui_name: &str) -> Self {
        match ui_name.to_ascii_lowercase().as_str() {
            "serif" | "times" => Self::Serif,
            "mono" | "monospace" | "courier" => Self::Mono,
            "calibri" | "segoe" => Self::CalibriLike,
            _ => Self::Sans,
        }
    }
}

pub fn parse_hex_color(hex: &str) -> PdfColor {
    let clean = hex.trim().trim_start_matches('#');
    if clean.len() == 6 && clean.is_ascii() {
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

/// Samples the median background RGB color (`#RRGGBB`) along the outer perimeter of `rect`
/// on `page_index` so **Cover & Text** masks blend invisibly into white or tinted paper.
pub fn sample_region_background_hex(
    pdf_engine: &PdfEngine,
    pdf_path: &Path,
    page_index: u32,
    rect: NormalizedRect,
    password: Option<String>,
) -> Result<String, String> {
    let zero_pwd = zeroize_optional_password(password);
    let stripped_bytes = if zero_pwd.is_none() {
        pdf_engine.get_cached_stripped_overlay_bytes(pdf_path)
    } else {
        None
    };

    pdf_engine.with_pdfium(|pdfium| {
        let pwd_ref = zero_pwd.as_ref().map(|z| z.as_str());
        let doc = if let Some(ref clean_bytes) = stripped_bytes {
            pdfium
                .load_pdf_from_byte_slice(clean_bytes.as_slice(), None)
                .map_err(|e| crate::pdf::common::friendly_pdfium_error(&e))?
        } else {
            pdfium
                .load_pdf_from_file(pdf_path, pwd_ref)
                .map_err(|e| crate::pdf::common::friendly_pdfium_error(&e))?
        };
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
    rtl_script: bool,
}

/// Resolves and embeds a TrueType fallback font from Windows system fonts (`C:\Windows\Fonts`),
/// with the built-in PDF Base-14 font family as a guaranteed safety fallback.
pub struct FallbackFontLoader {
    raw_ttf_cache: HashMap<FontCacheKey, Vec<u8>>,
    doc_tokens: HashMap<FontCacheKey, PdfFontToken>,
}

impl FallbackFontLoader {
    pub fn new() -> Self {
        Self {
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
        let rtl_script = contains_rtl_script(text_to_render);
        let key = FontCacheKey {
            category,
            bold,
            italic,
            cid_unicode,
            rtl_script,
        };
        if let Some(&tok) = self.doc_tokens.get(&key) {
            return tok;
        }

        if let Some(ttf_bytes) =
            self.get_or_read_ttf_bytes(category, bold, italic, cid_unicode, rtl_script)
        {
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
        rtl_script: bool,
    ) -> Option<Vec<u8>> {
        let cache_key = FontCacheKey {
            category,
            bold,
            italic,
            cid_unicode,
            rtl_script,
        };
        if let Some(bytes) = self.raw_ttf_cache.get(&cache_key) {
            return Some(bytes.clone());
        }

        let win_fonts = std::env::var_os("SystemRoot")
            .or_else(|| std::env::var_os("WINDIR"))
            .map(|root| PathBuf::from(root).join("Fonts"))
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows\Fonts"));
        // For Arabic/RTL text, prefer Windows fonts with complete Arabic Presentation Forms-B
        // glyph coverage (`arial*.ttf`, `times*.ttf`, `cour*.ttf`, `segoeui*.ttf`), avoiding
        // `consola*.ttf` and `georgia*.ttf` which do not include Arabic glyphs.
        let win_candidates: &[&str] = if rtl_script {
            match (category, bold, italic) {
                (FontFamilyCategory::Serif, true, true) => {
                    &["timesbi.ttf", "timesbd.ttf", "arialbd.ttf", "arial.ttf"]
                }
                (FontFamilyCategory::Serif, true, false) => {
                    &["timesbd.ttf", "arialbd.ttf", "times.ttf", "arial.ttf"]
                }
                (FontFamilyCategory::Serif, false, true) => {
                    &["timesi.ttf", "times.ttf", "arial.ttf"]
                }
                (FontFamilyCategory::Serif, false, false) => &["times.ttf", "arial.ttf"],
                (FontFamilyCategory::Mono, true, true) => {
                    &["courbi.ttf", "courbd.ttf", "arialbd.ttf", "arial.ttf"]
                }
                (FontFamilyCategory::Mono, true, false) => {
                    &["courbd.ttf", "cour.ttf", "arialbd.ttf", "arial.ttf"]
                }
                (FontFamilyCategory::Mono, false, true) => &["couri.ttf", "cour.ttf", "arial.ttf"],
                (FontFamilyCategory::Mono, false, false) => &["cour.ttf", "arial.ttf"],
                (_, true, true) => &["arialbi.ttf", "arialbd.ttf", "segoeuib.ttf", "arial.ttf"],
                (_, true, false) => &["arialbd.ttf", "segoeuib.ttf", "arial.ttf"],
                (_, false, true) => &["ariali.ttf", "arial.ttf", "segoeui.ttf"],
                (_, false, false) => &["arial.ttf", "segoeui.ttf"],
            }
        } else {
            // Note: when `cid_unicode` is true (codepoints > U+00FF), PDFium cannot resolve the
            // ASCII hyphen glyph of Windows `calibri*.ttf` and would draw an empty glyph instead.
            // Calibri-like text therefore uses Segoe UI in that mode. Shared-glyph `/ToUnicode`
            // entries written for any embedded font are repaired after saving by
            // `crate::pdf::tounicode::repair_tounicode_maps`.
            match (category, bold, italic, cid_unicode) {
                (FontFamilyCategory::CalibriLike, true, true, true) => {
                    &["segoeuiz.ttf", "arialbi.ttf", "segoeuib.ttf"]
                }
                (FontFamilyCategory::CalibriLike, true, false, true) => {
                    &["segoeuib.ttf", "arialbd.ttf"]
                }
                (FontFamilyCategory::CalibriLike, false, true, true) => {
                    &["segoeuii.ttf", "ariali.ttf", "segoeui.ttf"]
                }
                (FontFamilyCategory::CalibriLike, false, false, true) => {
                    &["segoeui.ttf", "arial.ttf"]
                }

                (FontFamilyCategory::CalibriLike, true, true, false) => {
                    &["calibriz.ttf", "segoeuiz.ttf", "calibrib.ttf", "arialbi.ttf"]
                }
                (FontFamilyCategory::CalibriLike, true, false, false) => {
                    &["calibrib.ttf", "segoeuib.ttf", "arialbd.ttf"]
                }
                (FontFamilyCategory::CalibriLike, false, true, false) => {
                    &["calibrii.ttf", "segoeuii.ttf", "calibri.ttf", "ariali.ttf"]
                }
                (FontFamilyCategory::CalibriLike, false, false, false) => {
                    &["calibri.ttf", "segoeui.ttf", "arial.ttf"]
                }

                (FontFamilyCategory::Sans, true, true, _) => {
                    &["arialbi.ttf", "segoeuiz.ttf", "arialbd.ttf"]
                }
                (FontFamilyCategory::Sans, true, false, _) => &["arialbd.ttf", "segoeuib.ttf"],
                (FontFamilyCategory::Sans, false, true, _) => {
                    &["ariali.ttf", "segoeuii.ttf", "arial.ttf"]
                }
                (FontFamilyCategory::Sans, false, false, _) => &["arial.ttf", "segoeui.ttf"],

                (FontFamilyCategory::Serif, true, true, _) => {
                    &["timesbi.ttf", "georgiaz.ttf", "timesbd.ttf"]
                }
                (FontFamilyCategory::Serif, true, false, _) => &["timesbd.ttf", "georgiab.ttf"],
                (FontFamilyCategory::Serif, false, true, _) => {
                    &["timesi.ttf", "georgiai.ttf", "times.ttf"]
                }
                (FontFamilyCategory::Serif, false, false, _) => &["times.ttf", "georgia.ttf"],

                (FontFamilyCategory::Mono, true, true, _) => {
                    &["consolaz.ttf", "courbi.ttf", "consolab.ttf", "courbd.ttf"]
                }
                (FontFamilyCategory::Mono, true, false, _) => &["consolab.ttf", "courbd.ttf"],
                (FontFamilyCategory::Mono, false, true, _) => {
                    &["consolai.ttf", "couri.ttf", "consola.ttf", "cour.ttf"]
                }
                (FontFamilyCategory::Mono, false, false, _) => &["consola.ttf", "cour.ttf"],
            }
        };

        for name in win_candidates {
            let candidate = win_fonts.join(name);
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
