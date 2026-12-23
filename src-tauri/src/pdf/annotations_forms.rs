use crate::fs_safe::transaction::{
    commit_pdf_bytes_safely, SafeSaveError, SafeSaveOutcome, SaveMode,
};
use crate::index::db::{compute_file_fingerprint, normalize_path_str};
use crate::pdf::editable_overlay::{
    embed_editable_overlay, strip_editable_overlay_from_path, EditableOverlayState,
};
use crate::pdf::engine::PdfEngine;
use crate::pdf::rtl_shaping::prepare_line_for_pdfium;
use crate::pdf::text_edit::{parse_hex_color, FallbackFontLoader, FontFamilyCategory};
use crate::pdf::viewer::NormalizedRect;
use image::codecs::png::PngEncoder;
use image::{ColorType, DynamicImage, ImageEncoder, Rgba, RgbaImage};
use lopdf::xref::XrefType;
use lopdf::{Document as LoDocument, Object};
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;
use zeroize::Zeroizing;

/// Writes `data` to `target` atomically via a unique sibling `.tmp` file + `sync_all()`.
fn atomic_write_file(target: &Path, data: &[u8]) -> Result<(), String> {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let fname = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let tmp = parent.join(format!(".{fname}.{}.tmp", Uuid::new_v4().simple()));
    let write_res = (|| -> Result<(), String> {
        let mut f = fs::File::create(&tmp)
            .map_err(|e| format!("Failed creating temp file {:?}: {e}", tmp))?;
        f.write_all(data)
            .map_err(|e| format!("Failed writing temp file {:?}: {e}", tmp))?;
        f.sync_all()
            .map_err(|e| format!("Failed flushing temp file {:?}: {e}", tmp))?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Failed finalizing file {:?}: {err}", target));
    }
    Ok(())
}

/// Checks whether a PDF on disk declares an `/Encrypt` trailer dictionary (including owner-only encryption).
pub fn is_pdf_file_encrypted(path: &Path) -> bool {
    LoDocument::load(path)
        .map(|doc| doc.is_encrypted())
        .unwrap_or(false)
}

// ============================================================================
// Local Visual E-Signature Store & Paper-Background Transparency Cleaner
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSignatureMeta {
    pub id: String,
    pub label: String,
    pub created_at_unix: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSignatureItem {
    pub id: String,
    pub label: String,
    pub created_at_unix: i64,
    /// Raw PNG bytes encoded as `data:image/png;base64,...` for instant offline rendering
    pub png_data_url: String,
}

pub fn list_saved_signatures(signatures_dir: &Path) -> Result<Vec<SavedSignatureItem>, String> {
    let manifest_path = signatures_dir.join("manifest.json");
    if !manifest_path.is_file() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|e| format!("Failed reading signatures manifest: {e}"))?;
    let metas: Vec<SavedSignatureMeta> = serde_json::from_str(&raw).unwrap_or_default();

    let mut out = Vec::new();
    for m in metas {
        let png_path = signatures_dir.join(format!("{}.png", m.id));
        if let Ok(bytes) = fs::read(&png_path) {
            if !bytes.is_empty() {
                out.push(SavedSignatureItem {
                    id: m.id,
                    label: m.label,
                    created_at_unix: m.created_at_unix,
                    png_data_url: format!("data:image/png;base64,{}", encode_base64(&bytes)),
                });
            }
        }
    }
    Ok(out)
}

pub fn save_signature_png(
    signatures_dir: &Path,
    label: &str,
    png_bytes: &[u8],
) -> Result<SavedSignatureItem, String> {
    fs::create_dir_all(signatures_dir)
        .map_err(|e| format!("Failed creating signatures folder: {e}"))?;

    // Verify valid image & auto-crop excess transparent border
    let img = image::load_from_memory(png_bytes)
        .map_err(|e| format!("Invalid signature image data: {e}"))?;
    let cropped_png = crop_and_encode_rgba_png(&img.to_rgba8())?;

    let id = format!("sig_{}", Uuid::new_v4().simple());
    let png_path = signatures_dir.join(format!("{id}.png"));
    atomic_write_file(&png_path, &cropped_png)
        .map_err(|e| format!("Failed saving signature PNG: {e}"))?;

    let manifest_path = signatures_dir.join("manifest.json");
    let mut metas: Vec<SavedSignatureMeta> = if manifest_path.is_file() {
        fs::read_to_string(&manifest_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    let now = unix_now_secs();
    let clean_label = if label.trim().is_empty() {
        "Signature".to_string()
    } else {
        label.trim().to_string()
    };

    metas.insert(
        0,
        SavedSignatureMeta {
            id: id.clone(),
            label: clean_label.clone(),
            created_at_unix: now,
        },
    );

    // Cap at 10 saved local signatures to keep picker clean
    while metas.len() > 10 {
        if let Some(removed) = metas.pop() {
            let _ = fs::remove_file(signatures_dir.join(format!("{}.png", removed.id)));
        }
    }

    let json = serde_json::to_string_pretty(&metas)
        .map_err(|e| format!("Serialize manifest failed: {e}"))?;
    atomic_write_file(&manifest_path, json.as_bytes())
        .map_err(|e| format!("Write manifest failed: {e}"))?;

    Ok(SavedSignatureItem {
        id,
        label: clean_label,
        created_at_unix: now,
        png_data_url: format!("data:image/png;base64,{}", encode_base64(&cropped_png)),
    })
}

pub fn delete_saved_signature(signatures_dir: &Path, id: &str) -> Result<(), String> {
    let manifest_path = signatures_dir.join("manifest.json");
    if manifest_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&manifest_path) {
            let mut metas: Vec<SavedSignatureMeta> = serde_json::from_str(&raw).unwrap_or_default();
            metas.retain(|m| m.id != id);
            if let Ok(json) = serde_json::to_string_pretty(&metas) {
                let _ = atomic_write_file(&manifest_path, json.as_bytes());
            }
        }
    }
    let _ = fs::remove_file(signatures_dir.join(format!("{id}.png")));
    Ok(())
}

/// Loads an uploaded photo/scan of a handwritten signature on paper, strips the
/// white/light paper background into clean anti-aliased alpha transparency,
/// tightly crops empty borders, and returns a `data:image/png;base64,...` URL + raw PNG bytes.
pub fn clean_uploaded_signature_image_file(image_path: &Path) -> Result<Vec<u8>, String> {
    let raw = fs::read(image_path)
        .map_err(|e| format!("Failed reading signature image {:?}: {e}", image_path))?;
    clean_signature_image_bytes(&raw)
}

pub fn clean_signature_image_bytes(raw_bytes: &[u8]) -> Result<Vec<u8>, String> {
    let decoded = image::load_from_memory(raw_bytes)
        .map_err(|e| format!("Unsupported signature image format: {e}"))?;
    let mut rgba = decoded.to_rgba8();
    let (w, h) = rgba.dimensions();
    if w == 0 || h == 0 {
        return Err("Signature image has empty dimensions.".to_string());
    }

    // Check if image ALREADY has a genuine transparent background
    let total_px = (w as usize) * (h as usize);
    let transparent_px = rgba.pixels().filter(|p| p.0[3] < 128).count();
    let already_transparent = (transparent_px * 100) / total_px.max(1) >= 15;

    if !already_transparent {
        // Measure median border paper luminance
        let mut border_lums: Vec<u8> = Vec::with_capacity(((w + h) * 2) as usize);
        for x in 0..w {
            border_lums.push(pixel_luminance(rgba.get_pixel(x, 0)));
            border_lums.push(pixel_luminance(rgba.get_pixel(x, h - 1)));
        }
        for y in 0..h {
            border_lums.push(pixel_luminance(rgba.get_pixel(0, y)));
            border_lums.push(pixel_luminance(rgba.get_pixel(w - 1, y)));
        }
        border_lums.sort_unstable();
        let paper_lum = border_lums
            .get(border_lums.len() / 2)
            .copied()
            .unwrap_or(240) as f32;

        let high_cut = (paper_lum * 0.88).max(150.0);
        let low_cut = (high_cut - 48.0).max(85.0);

        for px in rgba.pixels_mut() {
            let lum = pixel_luminance(px) as f32;
            if lum >= high_cut {
                px.0[3] = 0;
            } else if lum <= low_cut {
                px.0[3] = 255;
            } else {
                let ratio = (high_cut - lum) / (high_cut - low_cut).max(1.0);
                px.0[3] = (ratio.clamp(0.0, 1.0) * 255.0).round() as u8;
            }
        }
    }

    crop_and_encode_rgba_png(&rgba)
}

fn pixel_luminance(p: &Rgba<u8>) -> u8 {
    let r = p.0[0] as u32;
    let g = p.0[1] as u32;
    let b = p.0[2] as u32;
    ((r * 299 + g * 587 + b * 114) / 1000) as u8
}

fn crop_and_encode_rgba_png(rgba: &RgbaImage) -> Result<Vec<u8>, String> {
    let (w, h) = rgba.dimensions();
    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0u32;
    let mut max_y = 0u32;

    for (x, y, p) in rgba.enumerate_pixels() {
        if p.0[3] > 16 {
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x);
            max_y = max_y.max(y);
        }
    }

    let cropped: RgbaImage = if min_x <= max_x && min_y <= max_y {
        let pad = 6u32;
        let x0 = min_x.saturating_sub(pad);
        let y0 = min_y.saturating_sub(pad);
        let x1 = (max_x + pad).min(w - 1);
        let y1 = (max_y + pad).min(h - 1);
        image::imageops::crop_imm(rgba, x0, y0, x1 - x0 + 1, y1 - y0 + 1).to_image()
    } else {
        rgba.clone()
    };

    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(
            cropped.as_raw(),
            cropped.width(),
            cropped.height(),
            ColorType::Rgba8.into(),
        )
        .map_err(|e| format!("PNG encode failed: {e}"))?;
    Ok(out)
}

// ============================================================================
// Interactive AcroForm Inspection & Value Updates
// ============================================================================

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfFormFieldInfo {
    pub widget_id: String,
    pub page_index: u32,
    pub annotation_index: u32,
    pub field_name: String,
    /// `"text"`, `"multilineText"`, `"checkbox"`, `"radio"`, `"combo"`, `"list"`
    pub field_kind: String,
    pub rect: NormalizedRect,
    pub text_value: String,
    pub checked: bool,
    pub options: Vec<String>,
    pub read_only: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormFieldUpdateOp {
    pub page_index: u32,
    pub annotation_index: u32,
    pub field_name: String,
    pub field_kind: String,
    pub text_value: Option<String>,
    pub checked: Option<bool>,
}

pub fn inspect_pdf_form_fields(
    pdf_engine: &PdfEngine,
    pdf_path: &Path,
    password: Option<String>,
) -> Result<Vec<PdfFormFieldInfo>, String> {
    if !pdf_path.is_file() {
        return Err("PDF file does not exist.".to_string());
    }
    let zero_pwd: Option<Zeroizing<String>> =
        password.filter(|s| !s.is_empty()).map(Zeroizing::new);

    pdf_engine.with_pdfium(|pdfium| {
        let pwd_ref = zero_pwd.as_ref().map(|z| z.as_str());
        let doc = pdfium
            .load_pdf_from_file(pdf_path, pwd_ref)
            .map_err(|e| format!("Failed opening PDF for form inspection: {e}"))?;

        let mut fields = Vec::new();

        for (p_idx, page) in doc.pages().iter().enumerate() {
            let page_w = page.width().value.max(1.0);
            let page_h = page.height().value.max(1.0);

            for (a_idx, annot) in page.annotations().iter().enumerate() {
                let Some(field) = annot.as_form_field() else {
                    continue;
                };
                let Ok(b) = annot.bounds() else {
                    continue;
                };

                let left = (b.left().value / page_w).clamp(0.0, 1.0);
                let right = (b.right().value / page_w).clamp(0.0, 1.0);
                let top = (1.0 - (b.top().value / page_h)).clamp(0.0, 1.0);
                let bottom = (1.0 - (b.bottom().value / page_h)).clamp(0.0, 1.0);

                let rect = NormalizedRect {
                    left,
                    top,
                    width: (right - left).max(0.01),
                    height: (bottom - top).max(0.01),
                };

                let field_name = field.name().unwrap_or_default();
                let read_only = field.is_read_only();

                match field {
                    PdfFormField::Text(tf) => {
                        if tf.is_password() || tf.is_file_select() {
                            continue;
                        }
                        fields.push(PdfFormFieldInfo {
                            widget_id: format!("p{p_idx}_a{a_idx}"),
                            page_index: p_idx as u32,
                            annotation_index: a_idx as u32,
                            field_name,
                            field_kind: if tf.is_multiline() {
                                "multilineText".to_string()
                            } else {
                                "text".to_string()
                            },
                            rect,
                            text_value: tf.value().unwrap_or_default(),
                            checked: false,
                            options: Vec::new(),
                            read_only,
                        });
                    }
                    PdfFormField::Checkbox(cb) => {
                        fields.push(PdfFormFieldInfo {
                            widget_id: format!("p{p_idx}_a{a_idx}"),
                            page_index: p_idx as u32,
                            annotation_index: a_idx as u32,
                            field_name,
                            field_kind: "checkbox".to_string(),
                            rect,
                            text_value: String::new(),
                            checked: cb.is_checked().unwrap_or(false),
                            options: Vec::new(),
                            read_only,
                        });
                    }
                    PdfFormField::RadioButton(rb) => {
                        fields.push(PdfFormFieldInfo {
                            widget_id: format!("p{p_idx}_a{a_idx}"),
                            page_index: p_idx as u32,
                            annotation_index: a_idx as u32,
                            field_name,
                            field_kind: "radio".to_string(),
                            rect,
                            text_value: rb.group_value().unwrap_or_default(),
                            checked: rb.is_checked().unwrap_or(false),
                            options: Vec::new(),
                            read_only,
                        });
                    }
                    PdfFormField::ComboBox(combo) => {
                        let opts: Vec<String> = combo
                            .options()
                            .iter()
                            .filter_map(|o| o.label().cloned())
                            .collect();
                        fields.push(PdfFormFieldInfo {
                            widget_id: format!("p{p_idx}_a{a_idx}"),
                            page_index: p_idx as u32,
                            annotation_index: a_idx as u32,
                            field_name,
                            field_kind: "combo".to_string(),
                            rect,
                            text_value: combo.value().unwrap_or_default(),
                            checked: false,
                            options: opts,
                            read_only,
                        });
                    }
                    PdfFormField::ListBox(lb) => {
                        let opts: Vec<String> = lb
                            .options()
                            .iter()
                            .filter_map(|o| o.label().cloned())
                            .collect();
                        fields.push(PdfFormFieldInfo {
                            widget_id: format!("p{p_idx}_a{a_idx}"),
                            page_index: p_idx as u32,
                            annotation_index: a_idx as u32,
                            field_name,
                            field_kind: "list".to_string(),
                            rect,
                            text_value: lb.value().unwrap_or_default(),
                            checked: false,
                            options: opts,
                            read_only,
                        });
                    }
                    _ => {}
                }
            }
        }

        Ok(fields)
    })
}

// ============================================================================
// Edit PDF Operations & Atomic Commit Pipeline
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddedTextBoxOp {
    pub page_index: u32,
    /// Top-left normalized `[0..1]` box on page
    pub left: f32,
    pub top: f32,
    pub width: f32,
    pub height: f32,
    pub text: String,
    pub font_family: String,
    pub font_size_pts: f32,
    pub color_hex: String,
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub italic: bool,
    /// When `Some("#FFFFFF")` / sampled paper hex, draws an opaque mask behind the text
    /// (**Cover & Text** mode for scanned pages & non-decomposable vector spans).
    pub cover_background_hex: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddedImageOp {
    pub page_index: u32,
    pub left: f32,
    pub top: f32,
    pub width: f32,
    pub height: f32,
    /// Either a `data:image/...;base64,...` URL (for signatures / inline stamps) OR a local image file path
    pub image_source: String,
    #[serde(default)]
    pub rotation_degrees: f32,
    #[serde(default)]
    pub is_signature: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum EditorAnnotationOp {
    /// Highlight, Underline, or Strikethrough
    #[serde(rename_all = "camelCase")]
    TextMarkup {
        page_index: u32,
        /// `"highlight"`, `"underline"`, or `"strikeout"`
        markup_type: String,
        left: f32,
        top: f32,
        width: f32,
        height: f32,
        color_hex: String,
    },
    /// Smooth freehand ink polyline
    #[serde(rename_all = "camelCase")]
    FreehandInk {
        page_index: u32,
        /// Normalized `(x, y)` points in `[0.0..1.0]` top-left coordinates
        points: Vec<(f32, f32)>,
        color_hex: String,
        stroke_width_pts: f32,
    },
    /// Rectangle, Ellipse, Line, or Arrow
    #[serde(rename_all = "camelCase")]
    Shape {
        page_index: u32,
        /// `"rectangle"`, `"ellipse"`, `"line"`, or `"arrow"`
        shape_type: String,
        start_x: f32,
        start_y: f32,
        end_x: f32,
        end_y: f32,
        stroke_color_hex: String,
        fill_color_hex: Option<String>,
        stroke_width_pts: f32,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfEditCommitRequest {
    pub source_path: String,
    pub password: Option<String>,
    #[serde(default)]
    pub added_texts: Vec<AddedTextBoxOp>,
    #[serde(default)]
    pub added_images: Vec<AddedImageOp>,
    #[serde(default)]
    pub annotations: Vec<EditorAnnotationOp>,
    #[serde(default)]
    pub form_updates: Vec<FormFieldUpdateOp>,
    #[serde(default)]
    pub flatten_forms: bool,
}

pub fn execute_commit_pdf_edits(
    pdf_engine: &PdfEngine,
    req: &PdfEditCommitRequest,
    save_mode: SaveMode,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    let src_path = Path::new(&req.source_path);
    if !src_path.is_file() {
        return Err(SafeSaveError::io_error("Source PDF does not exist on disk."));
    }

    let zero_pwd: Option<Zeroizing<String>> = req
        .password
        .clone()
        .filter(|s| !s.is_empty())
        .map(Zeroizing::new);

    // Strip any prior LocalPDF editable overlay so re-editing never duplicates previous layers
    let stripped_source_bytes = if zero_pwd.is_none() {
        strip_editable_overlay_from_path(src_path)
    } else {
        None
    };

    // Pre-decode any added images / visual e-signatures before entering the PDFium lock
    let mut decoded_added_images: Vec<(&AddedImageOp, DynamicImage)> =
        Vec::with_capacity(req.added_images.len());
    for img_op in &req.added_images {
        let dyn_img = load_image_from_source(&img_op.image_source)
            .map_err(SafeSaveError::io_error)?;
        decoded_added_images.push((img_op, dyn_img));
    }

    // Apply base PDFium mutations (Text/Checkbox AcroForm updates & password unlock if needed)
    let (mut edited_bytes, page_dims) = pdf_engine
        .with_pdfium(|pdfium| {
            let pwd_ref = zero_pwd.as_ref().map(|z| z.as_str());
            let mut loaded_doc = if let Some(ref stripped) = stripped_source_bytes {
                pdfium
                    .load_pdf_from_byte_slice(stripped, None)
                    .map_err(|e| format!("Failed opening stripped base PDF for editing: {e}"))?
            } else {
                pdfium
                    .load_pdf_from_file(src_path, pwd_ref)
                    .map_err(|e| format!("Failed opening PDF for editing: {e}"))?
            };
            let mut doc = if pwd_ref.is_some() {
                let mut clean_doc = pdfium
                    .create_new_pdf()
                    .map_err(|e| format!("Failed creating unlocked working PDF: {e}"))?;
                clean_doc
                    .pages_mut()
                    .append(&mut loaded_doc)
                    .map_err(|e| format!("Failed importing unlocked pages for editing: {e}"))?;
                clean_doc
            } else {
                loaded_doc
            };

            let dims: Vec<(f32, f32)> = doc
                .pages()
                .iter()
                .map(|p| (p.width().value.max(1.0), p.height().value.max(1.0)))
                .collect();

            // AcroForm Text & Checkbox updates directly via PDFium
            for fu in &req.form_updates {
                apply_pdfium_form_field_update(&mut doc, fu)?;
            }

            let bytes = doc
                .save_to_bytes()
                .map_err(|e| format!("Failed serializing edited PDF: {e}"))?;
            Ok((bytes, dims))
        })
        .map_err(SafeSaveError::io_error)?;

    let page_count = page_dims.len() as u32;

    // Apply Choice (Combo/List) & Radio `/V` updates and `/NeedAppearances true` via `lopdf`
    if !req.form_updates.is_empty() {
        if let Ok(updated) = apply_lopdf_form_updates_and_need_appearances(&edited_bytes, &req.form_updates) {
            edited_bytes = updated;
        }
    }

    // Flatten form fields (`page.flatten()`) via PDFium BEFORE adding editable LocalPDF annotations
    if req.flatten_forms {
        edited_bytes = pdf_engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium
                    .load_pdf_from_byte_slice(&edited_bytes, None)
                    .map_err(|e| format!("Failed reloading PDF for flattening: {e}"))?;
                let count = doc.pages().len();
                for idx in 0..count {
                    if let Ok(mut page) = doc.pages_mut().get(idx) {
                        let _ = page.flatten();
                    }
                }
                doc.save_to_bytes()
                    .map_err(|e| format!("Failed saving flattened PDF: {e}"))
            })
            .map_err(SafeSaveError::io_error)?;
    }

    // Render visual overlay items (added texts, cover masks, images/signatures, text markups,
    // freehand ink, and shapes) onto an isolated overlay PDF so they embed cleanly as a
    // `/LocalPDFOverlay` Form XObject that displays identically across all PDF viewers.
    let has_added_texts = req
        .added_texts
        .iter()
        .any(|tb| !tb.text.trim().is_empty() || tb.cover_background_hex.is_some());
    let has_visual_overlay =
        has_added_texts || !decoded_added_images.is_empty() || !req.annotations.is_empty();

    if has_visual_overlay {
        let mut overlay_pdf_bytes = pdf_engine
            .with_pdfium(|pdfium| {
                let mut ov_doc = pdfium
                    .create_new_pdf()
                    .map_err(|e| format!("Failed creating overlay PDF: {e}"))?;
                for &(w, h) in &page_dims {
                    let size = PdfPagePaperSize::from_points(PdfPoints::new(w), PdfPoints::new(h));
                    ov_doc
                        .pages_mut()
                        .create_page_at_end(size)
                        .map_err(|e| format!("Failed creating overlay page: {e}"))?;
                }

                let mut font_loader = FallbackFontLoader::new();

                for tb in &req.added_texts {
                    if tb.text.trim().is_empty() && tb.cover_background_hex.is_none() {
                        continue;
                    }
                    apply_added_text_or_cover_box(&mut ov_doc, tb, &mut font_loader)?;
                }

                for (img_op, dyn_img) in &decoded_added_images {
                    apply_added_image(&mut ov_doc, img_op, dyn_img)?;
                }

                for annot_op in &req.annotations {
                    apply_annotation_or_vector_markup(&mut ov_doc, annot_op)?;
                }

                ov_doc
                    .save_to_bytes()
                    .map_err(|e| format!("Failed serializing overlay PDF: {e}"))
            })
            .map_err(SafeSaveError::io_error)?;

        if has_added_texts {
            if let Ok(Some(repaired)) =
                crate::pdf::tounicode::repair_tounicode_maps(&overlay_pdf_bytes)
            {
                overlay_pdf_bytes = repaired;
            }
        }

        let overlay_state = EditableOverlayState {
            added_texts: req.added_texts.clone(),
            added_images: req.added_images.clone(),
            annotations: req.annotations.clone(),
        };
        edited_bytes = embed_editable_overlay(&edited_bytes, &overlay_pdf_bytes, &overlay_state)
            .map_err(SafeSaveError::io_error)?;
    }

    // Commit atomically (`.tmp` write, fsync, PDFium verify, lock check, Recycle Bin swap)
    commit_pdf_bytes_safely(&edited_bytes, page_count, save_mode, pdf_engine)
}

fn apply_added_text_or_cover_box<'a>(
    doc: &mut PdfDocument<'a>,
    tb: &AddedTextBoxOp,
    font_loader: &mut FallbackFontLoader,
) -> Result<(), String> {
    let page_u16 =
        u16::try_from(tb.page_index).map_err(|_| "Page index overflow".to_string())?;
    let (page_w, page_h) = {
        let page = doc
            .pages()
            .get(page_u16)
            .map_err(|e| format!("Failed accessing page {}: {e}", tb.page_index + 1))?;
        (page.width().value.max(1.0), page.height().value.max(1.0))
    };

    let left_pts = tb.left * page_w;
    let right_pts = (tb.left + tb.width) * page_w;
    let top_pts = page_h * (1.0 - tb.top);
    let bottom_pts = page_h * (1.0 - (tb.top + tb.height));

    // Optional opaque background cover rectangle (Cover & Text mode)
    if let Some(ref bg_hex) = tb.cover_background_hex {
        let bg_color = parse_hex_color(bg_hex);
        let rect = PdfRect::new_from_values(
            bottom_pts.min(top_pts),
            left_pts.min(right_pts),
            top_pts.max(bottom_pts),
            right_pts.max(left_pts),
        );
        let mut page = doc
            .pages_mut()
            .get(page_u16)
            .map_err(|e| format!("Failed accessing page: {e}"))?;
        page.objects_mut()
            .create_path_object_rect(rect, None, None, Some(bg_color))
            .map_err(|e| format!("Failed creating cover mask rectangle: {e}"))?;
    }

    if tb.text.trim().is_empty() {
        return Ok(());
    }

    let category = FontFamilyCategory::from_ui_family(&tb.font_family);
    let font_size = tb.font_size_pts.clamp(5.0, 144.0);
    let text_color = parse_hex_color(&tb.color_hex);
    let line_height = font_size * 1.24;
    let max_line_w = (right_pts - left_pts - 4.0).max(font_size);

    let mut wrapped_lines: Vec<String> = Vec::new();
    for raw_para in tb.text.split('\n') {
        let para = raw_para.trim_end_matches('\r');
        if para.trim().is_empty() {
            wrapped_lines.push(String::new());
            continue;
        }
        wrapped_lines.extend(wrap_logical_line_for_width(
            doc,
            font_loader,
            category,
            tb.bold,
            tb.italic,
            font_size,
            max_line_w,
            para,
        ));
    }

    for (line_idx, raw_line) in wrapped_lines.iter().enumerate() {
        if raw_line.trim().is_empty() {
            continue;
        }
        let shaped = prepare_line_for_pdfium(raw_line);
        let tok = font_loader.resolve_font(doc, category, tb.bold, tb.italic, &shaped.visual_text);
        let mut text_obj =
            PdfPageTextObject::new(doc, &shaped.visual_text, tok, PdfPoints::new(font_size))
                .map_err(|e| format!("Failed creating text object: {e}"))?;
        let _ = text_obj.set_fill_color(text_color);

        let baseline_x = if shaped.is_rtl {
            let text_w = text_obj
                .bounds()
                .map(|b| b.width().value.abs())
                .unwrap_or(0.0);
            (right_pts - 2.0 - text_w).max(left_pts + 2.0)
        } else {
            left_pts + 2.0
        };
        let baseline_y = top_pts - font_size - (line_idx as f32 * line_height);
        text_obj
            .translate(PdfPoints::new(baseline_x), PdfPoints::new(baseline_y))
            .map_err(|e| format!("Failed positioning text line: {e}"))?;

        let mut page = doc
            .pages_mut()
            .get(page_u16)
            .map_err(|e| format!("Failed opening page for text insert: {e}"))?;
        page.objects_mut()
            .add_text_object(text_obj)
            .map_err(|e| format!("Failed adding text object: {e}"))?;
    }

    Ok(())
}

fn measure_logical_line_width<'a>(
    doc: &mut PdfDocument<'a>,
    font_loader: &mut FallbackFontLoader,
    category: FontFamilyCategory,
    bold: bool,
    italic: bool,
    font_size: f32,
    logical_line: &str,
) -> f32 {
    if logical_line.is_empty() {
        return 0.0;
    }
    let shaped = prepare_line_for_pdfium(logical_line);
    let tok = font_loader.resolve_font(doc, category, bold, italic, &shaped.visual_text);
    PdfPageTextObject::new(doc, &shaped.visual_text, tok, PdfPoints::new(font_size))
        .ok()
        .and_then(|obj| obj.bounds().ok())
        .map(|b| b.width().value.abs())
        .unwrap_or(0.0)
}

#[allow(clippy::too_many_arguments)]
fn wrap_logical_line_for_width<'a>(
    doc: &mut PdfDocument<'a>,
    font_loader: &mut FallbackFontLoader,
    category: FontFamilyCategory,
    bold: bool,
    italic: bool,
    font_size: f32,
    max_width_pts: f32,
    logical_line: &str,
) -> Vec<String> {
    if measure_logical_line_width(
        doc,
        font_loader,
        category,
        bold,
        italic,
        font_size,
        logical_line,
    ) <= max_width_pts
    {
        return vec![logical_line.to_string()];
    }

    let mut out: Vec<String> = Vec::new();
    let mut current = String::new();

    for word in logical_line.split_whitespace() {
        let candidate = if current.is_empty() {
            word.to_string()
        } else {
            format!("{current} {word}")
        };
        let cand_w = measure_logical_line_width(
            doc,
            font_loader,
            category,
            bold,
            italic,
            font_size,
            &candidate,
        );
        if cand_w <= max_width_pts {
            current = candidate;
            continue;
        }

        if !current.is_empty() {
            out.push(std::mem::take(&mut current));
        }

        // If a single token is wider than `max_width_pts`, split it at character boundaries
        if measure_logical_line_width(doc, font_loader, category, bold, italic, font_size, word)
            <= max_width_pts
        {
            current = word.to_string();
        } else {
            let mut chunk = String::new();
            for ch in word.chars() {
                let mut next = chunk.clone();
                next.push(ch);
                if !chunk.is_empty()
                    && measure_logical_line_width(
                        doc,
                        font_loader,
                        category,
                        bold,
                        italic,
                        font_size,
                        &next,
                    ) > max_width_pts
                {
                    out.push(std::mem::take(&mut chunk));
                }
                chunk.push(ch);
            }
            current = chunk;
        }
    }

    if !current.is_empty() {
        out.push(current);
    }
    if out.is_empty() {
        out.push(logical_line.to_string());
    }
    out
}

fn apply_added_image<'a>(
    doc: &mut PdfDocument<'a>,
    img_op: &AddedImageOp,
    dyn_img: &DynamicImage,
) -> Result<(), String> {
    let page_u16 =
        u16::try_from(img_op.page_index).map_err(|_| "Page index overflow".to_string())?;
    let mut page = doc
        .pages_mut()
        .get(page_u16)
        .map_err(|e| format!("Failed opening page {}: {e}", img_op.page_index + 1))?;

    let page_w = page.width().value.max(1.0);
    let page_h = page.height().value.max(1.0);

    let x_pts = img_op.left * page_w;
    let w_pts = (img_op.width * page_w).max(4.0);
    let h_pts = (img_op.height * page_h).max(4.0);
    let y_bottom_pts = page_h * (1.0 - (img_op.top + img_op.height));

    let rotated_cow;
    let effective_img = if img_op.rotation_degrees.abs() > 0.5 {
        let norm = (img_op.rotation_degrees.round() as i32).rem_euclid(360);
        rotated_cow = match norm {
            90 => Some(dyn_img.rotate90()),
            180 => Some(dyn_img.rotate180()),
            270 => Some(dyn_img.rotate270()),
            _ => None,
        };
        rotated_cow.as_ref().unwrap_or(dyn_img)
    } else {
        dyn_img
    };

    page.objects_mut()
        .create_image_object(
            PdfPoints::new(x_pts),
            PdfPoints::new(y_bottom_pts),
            effective_img,
            Some(PdfPoints::new(w_pts)),
            Some(PdfPoints::new(h_pts)),
        )
        .map_err(|e| format!("Failed placing image/signature on page: {e}"))?;

    Ok(())
}

fn apply_annotation_or_vector_markup<'a>(
    doc: &mut PdfDocument<'a>,
    op: &EditorAnnotationOp,
) -> Result<(), String> {
    match op {
        EditorAnnotationOp::TextMarkup {
            page_index,
            markup_type,
            left,
            top,
            width,
            height,
            color_hex,
        } => {
            let page_u16 =
                u16::try_from(*page_index).map_err(|_| "Page index overflow".to_string())?;
            let mut page = doc
                .pages_mut()
                .get(page_u16)
                .map_err(|e| format!("Failed opening page: {e}"))?;
            let page_w = page.width().value.max(1.0);
            let page_h = page.height().value.max(1.0);

            let l = left * page_w;
            let r = (left + width) * page_w;
            let t = page_h * (1.0 - top);
            let b = page_h * (1.0 - (top + height));
            let min_x = l.min(r);
            let max_x = l.max(r);
            let min_y = b.min(t);
            let max_y = b.max(t);

            let base_c = parse_hex_color(color_hex);

            match markup_type.as_str() {
                "underline" => {
                    let y = (min_y + 1.25).min(max_y);
                    page.objects_mut()
                        .create_path_object_line(
                            PdfPoints::new(min_x),
                            PdfPoints::new(y),
                            PdfPoints::new(max_x),
                            PdfPoints::new(y),
                            base_c,
                            PdfPoints::new(2.0),
                        )
                        .map_err(|e| format!("Underline markup failed: {e}"))?;
                }
                "strikeout" => {
                    let y = (min_y + max_y) * 0.5;
                    page.objects_mut()
                        .create_path_object_line(
                            PdfPoints::new(min_x),
                            PdfPoints::new(y),
                            PdfPoints::new(max_x),
                            PdfPoints::new(y),
                            base_c,
                            PdfPoints::new(2.0),
                        )
                        .map_err(|e| format!("Strikeout markup failed: {e}"))?;
                }
                _ => {
                    let rect = PdfRect::new_from_values(min_y, min_x, max_y, max_x);
                    let hl_color = PdfColor::new(base_c.red(), base_c.green(), base_c.blue(), 90);
                    page.objects_mut()
                        .create_path_object_rect(rect, None, None, Some(hl_color))
                        .map_err(|e| format!("Highlight markup failed: {e}"))?;
                }
            }
        }
        EditorAnnotationOp::FreehandInk {
            page_index,
            points,
            color_hex,
            stroke_width_pts,
        } => {
            if points.len() < 2 {
                return Ok(());
            }
            let page_u16 =
                u16::try_from(*page_index).map_err(|_| "Page index overflow".to_string())?;
            let (page_w, page_h) = {
                let p = doc
                    .pages()
                    .get(page_u16)
                    .map_err(|e| format!("Page error: {e}"))?;
                (p.width().value.max(1.0), p.height().value.max(1.0))
            };

            let stroke_c = parse_hex_color(color_hex);
            let sw = PdfPoints::new(stroke_width_pts.clamp(0.5, 24.0));
            let (x0, y0) = (points[0].0 * page_w, page_h * (1.0 - points[0].1));

            let mut path = PdfPagePathObject::new(
                doc,
                PdfPoints::new(x0),
                PdfPoints::new(y0),
                Some(stroke_c),
                Some(sw),
                None,
            )
            .map_err(|e| format!("Create ink path failed: {e}"))?;

            for &(nx, ny) in &points[1..] {
                let px = nx * page_w;
                let py = page_h * (1.0 - ny);
                let _ = path.line_to(PdfPoints::new(px), PdfPoints::new(py));
            }

            let mut page = doc
                .pages_mut()
                .get(page_u16)
                .map_err(|e| format!("Page error: {e}"))?;
            page.objects_mut()
                .add_path_object(path)
                .map_err(|e| format!("Add ink path failed: {e}"))?;
        }
        EditorAnnotationOp::Shape {
            page_index,
            shape_type,
            start_x,
            start_y,
            end_x,
            end_y,
            stroke_color_hex,
            fill_color_hex,
            stroke_width_pts,
        } => {
            let page_u16 =
                u16::try_from(*page_index).map_err(|_| "Page index overflow".to_string())?;
            let mut page = doc
                .pages_mut()
                .get(page_u16)
                .map_err(|e| format!("Page error: {e}"))?;
            let page_w = page.width().value.max(1.0);
            let page_h = page.height().value.max(1.0);

            let x1 = start_x * page_w;
            let y1 = page_h * (1.0 - start_y);
            let x2 = end_x * page_w;
            let y2 = page_h * (1.0 - end_y);

            let stroke_c = parse_hex_color(stroke_color_hex);
            let fill_c = fill_color_hex.as_deref().map(parse_hex_color);
            let sw = PdfPoints::new(stroke_width_pts.clamp(0.5, 24.0));

            match shape_type.as_str() {
                "ellipse" => {
                    let rect = PdfRect::new_from_values(
                        y1.min(y2),
                        x1.min(x2),
                        y1.max(y2),
                        x1.max(x2),
                    );
                    page.objects_mut()
                        .create_path_object_ellipse(rect, Some(stroke_c), Some(sw), fill_c)
                        .map_err(|e| format!("Ellipse shape failed: {e}"))?;
                }
                "line" => {
                    page.objects_mut()
                        .create_path_object_line(
                            PdfPoints::new(x1),
                            PdfPoints::new(y1),
                            PdfPoints::new(x2),
                            PdfPoints::new(y2),
                            stroke_c,
                            sw,
                        )
                        .map_err(|e| format!("Line shape failed: {e}"))?;
                }
                "arrow" => {
                    page.objects_mut()
                        .create_path_object_line(
                            PdfPoints::new(x1),
                            PdfPoints::new(y1),
                            PdfPoints::new(x2),
                            PdfPoints::new(y2),
                            stroke_c,
                            sw,
                        )
                        .map_err(|e| format!("Arrow shaft failed: {e}"))?;

                    let dx = x2 - x1;
                    let dy = y2 - y1;
                    let len = (dx * dx + dy * dy).sqrt();
                    if len > 2.0 {
                        let angle = dy.atan2(dx);
                        let head_len = (stroke_width_pts * 4.2).clamp(8.0, 22.0);
                        let spread = 0.48f32;
                        for sign in [-1.0f32, 1.0f32] {
                            let wing_angle = angle + std::f32::consts::PI + sign * spread;
                            let wx = x2 + head_len * wing_angle.cos();
                            let wy = y2 + head_len * wing_angle.sin();
                            let _ = page.objects_mut().create_path_object_line(
                                PdfPoints::new(x2),
                                PdfPoints::new(y2),
                                PdfPoints::new(wx),
                                PdfPoints::new(wy),
                                stroke_c,
                                sw,
                            );
                        }
                    }
                }
                _ => {
                    let rect = PdfRect::new_from_values(
                        y1.min(y2),
                        x1.min(x2),
                        y1.max(y2),
                        x1.max(x2),
                    );
                    page.objects_mut()
                        .create_path_object_rect(rect, Some(stroke_c), Some(sw), fill_c)
                        .map_err(|e| format!("Rectangle shape failed: {e}"))?;
                }
            }
        }
    }
    Ok(())
}

fn apply_pdfium_form_field_update<'a>(
    doc: &mut PdfDocument<'a>,
    fu: &FormFieldUpdateOp,
) -> Result<(), String> {
    let Ok(page_u16) = u16::try_from(fu.page_index) else {
        return Ok(());
    };
    let Ok(mut page) = doc.pages_mut().get(page_u16) else {
        return Ok(());
    };
    let Ok(mut annot) = page.annotations_mut().get(fu.annotation_index as usize) else {
        return Ok(());
    };
    let Some(field) = annot.as_form_field_mut() else {
        return Ok(());
    };

    match field {
        PdfFormField::Text(tf) => {
            if let Some(ref val) = fu.text_value {
                let _ = tf.set_value(val);
            }
        }
        PdfFormField::Checkbox(cb) => {
            if let Some(checked) = fu.checked {
                let _ = cb.set_checked(checked);
            }
        }
        _ => {}
    }
    Ok(())
}

fn apply_lopdf_form_updates_and_need_appearances(
    pdf_bytes: &[u8],
    updates: &[FormFieldUpdateOp],
) -> Result<Vec<u8>, String> {
    let mut doc = LoDocument::load_mem(pdf_bytes)
        .map_err(|e| format!("lopdf load form update failed: {e}"))?;

    let choice_or_text_by_name: HashMap<&str, &FormFieldUpdateOp> = updates
        .iter()
        .filter(|u| !u.field_name.is_empty())
        .map(|u| (u.field_name.as_str(), u))
        .collect();

    // Ensure `/AcroForm << /NeedAppearances true >>` so all viewers render updated values cleanly
    if let Ok(cat) = doc.catalog() {
        if let Ok(acro_ref) = cat.get(b"AcroForm").and_then(Object::as_reference) {
            if let Ok(acro_dict) = doc.get_object_mut(acro_ref).and_then(Object::as_dict_mut) {
                acro_dict.set("NeedAppearances", true);
            }
        }
    }

    if !choice_or_text_by_name.is_empty() {
        let all_ids: Vec<_> = doc.objects.keys().copied().collect();
        for oid in all_ids {
            let matched_name: Option<String> = doc
                .get_object(oid)
                .and_then(Object::as_dict)
                .ok()
                .and_then(|d| d.get(b"T").ok())
                .and_then(|t| t.as_str().ok())
                .map(|b| String::from_utf8_lossy(b).into_owned());

            if let Some(name) = matched_name {
                if let Some(op) = choice_or_text_by_name.get(name.as_str()) {
                    if matches!(op.field_kind.as_str(), "combo" | "list") {
                        if let Some(ref val) = op.text_value {
                            if let Ok(dict) = doc.get_object_mut(oid).and_then(Object::as_dict_mut)
                            {
                                dict.set("V", Object::string_literal(val.as_str()));
                                dict.remove(b"AP");
                            }
                        }
                    }
                }
            }
        }
    }

    // Apply Radio Button selections directly via PDF 1.7 `/AP /N` state names (`/AS` + `/Parent /V`)
    let page_ids: Vec<lopdf::ObjectId> = doc.get_pages().into_values().collect();
    for op in updates
        .iter()
        .filter(|u| u.field_kind == "radio" && u.checked == Some(true))
    {
        let Some(&page_oid) = page_ids.get(op.page_index as usize) else {
            continue;
        };
        let annot_oid = doc
            .get_object(page_oid)
            .and_then(Object::as_dict)
            .ok()
            .and_then(|d| d.get(b"Annots").ok())
            .and_then(|a| match a {
                Object::Reference(r) => doc.get_object(*r).ok(),
                other => Some(other),
            })
            .and_then(|a| a.as_array().ok())
            .and_then(|arr| arr.get(op.annotation_index as usize))
            .and_then(|item| item.as_reference().ok());

        let Some(widget_oid) = annot_oid else {
            continue;
        };

        // Discover the widget's non-`/Off` appearance state name from `/AP /N`
        let (on_name, parent_oid) = {
            let Ok(wdict) = doc.get_object(widget_oid).and_then(Object::as_dict) else {
                continue;
            };
            let parent = wdict.get(b"Parent").and_then(Object::as_reference).ok();
            let ap_n_dict = wdict
                .get(b"AP")
                .ok()
                .and_then(|ap| match ap {
                    Object::Reference(r) => doc.get_object(*r).ok(),
                    other => Some(other),
                })
                .and_then(|ap| ap.as_dict().ok())
                .and_then(|apd| apd.get(b"N").ok())
                .and_then(|n| match n {
                    Object::Reference(r) => doc.get_object(*r).ok(),
                    other => Some(other),
                })
                .and_then(|n| n.as_dict().ok());

            let found_key = ap_n_dict
                .and_then(|nd| {
                    nd.iter()
                        .map(|(k, _)| k.clone())
                        .find(|k| k.as_slice() != b"Off")
                })
                .unwrap_or_else(|| b"Yes".to_vec());
            (found_key, parent)
        };

        // Reset sibling widgets in the same radio group to `/Off`, then select `widget_oid`
        if let Some(p_oid) = parent_oid {
            let sibling_ids: Vec<lopdf::ObjectId> = doc
                .get_object(p_oid)
                .and_then(Object::as_dict)
                .ok()
                .and_then(|pd| pd.get(b"Kids").ok())
                .and_then(|k| k.as_array().ok())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| item.as_reference().ok())
                        .collect()
                })
                .unwrap_or_default();

            for sib in sibling_ids {
                if let Ok(sdict) = doc.get_object_mut(sib).and_then(Object::as_dict_mut) {
                    let state = if sib == widget_oid {
                        on_name.clone()
                    } else {
                        b"Off".to_vec()
                    };
                    sdict.set("AS", Object::Name(state));
                }
            }
            if let Ok(pdict) = doc.get_object_mut(p_oid).and_then(Object::as_dict_mut) {
                pdict.set("V", Object::Name(on_name));
            }
        } else if let Ok(wdict) = doc.get_object_mut(widget_oid).and_then(Object::as_dict_mut) {
            wdict.set("AS", Object::Name(on_name.clone()));
            wdict.set("V", Object::Name(on_name));
        }
    }

    doc.reference_table.cross_reference_type = XrefType::CrossReferenceTable;
    for stale_key in [
        b"Type".as_slice(),
        b"W".as_slice(),
        b"Index".as_slice(),
        b"Filter".as_slice(),
        b"DecodeParms".as_slice(),
        b"Length".as_slice(),
        b"Prev".as_slice(),
    ] {
        doc.trailer.remove(stale_key);
    }

    let mut out = Vec::with_capacity(pdf_bytes.len() + 512);
    doc.save_to(&mut out)
        .map_err(|e| format!("lopdf form save failed: {e}"))?;
    Ok(out)
}

fn load_image_from_source(source: &str) -> Result<DynamicImage, String> {
    let trimmed = source.trim();
    if let Some(b64_idx) = trimmed.find(";base64,") {
        let b64 = &trimmed[b64_idx + 8..];
        let bytes = decode_base64(b64)?;
        image::load_from_memory(&bytes)
            .map_err(|e| format!("Failed decoding inline image/signature: {e}"))
    } else {
        let p = Path::new(trimmed);
        let bytes = fs::read(p)
            .map_err(|e| format!("Failed reading image file {:?}: {e}", p))?;
        image::load_from_memory(&bytes)
            .map_err(|e| format!("Unsupported image file {:?}: {e}", p))
    }
}

// ============================================================================
// Crash-Recovery Draft Persistence (`%LOCALAPPDATA%\LocalPDF\recovery\`)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryDraftEnvelope {
    pub source_path: String,
    pub file_fingerprint: String,
    pub saved_at_unix: i64,
    pub draft_json: String,
}

fn recovery_file_for_path(recovery_dir: &Path, source_path: &Path) -> std::path::PathBuf {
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

// ============================================================================
// Minimal zero-dependency RFC 4648 Base64 helpers (for local signature data URLs)
// ============================================================================

const B64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn encode_base64(input: &[u8]) -> String {
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(B64_ALPHABET[((triple >> 18) & 0x3F) as usize] as char);
        out.push(B64_ALPHABET[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_ALPHABET[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_ALPHABET[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut table = [255u8; 256];
    for (i, &ch) in B64_ALPHABET.iter().enumerate() {
        table[ch as usize] = i as u8;
    }

    let filtered: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace() && *b != b'=')
        .collect();

    let mut out = Vec::with_capacity((filtered.len() * 3) / 4);
    for chunk in filtered.chunks(4) {
        if chunk.len() < 2 {
            break;
        }
        let v0 = table[chunk[0] as usize];
        let v1 = table[chunk[1] as usize];
        if v0 == 255 || v1 == 255 {
            return Err("Invalid base64 byte.".to_string());
        }
        out.push((v0 << 2) | (v1 >> 4));
        if chunk.len() > 2 {
            let v2 = table[chunk[2] as usize];
            if v2 == 255 {
                return Err("Invalid base64 byte.".to_string());
            }
            out.push((v1 << 4) | (v2 >> 2));
            if chunk.len() > 3 {
                let v3 = table[chunk[3] as usize];
                if v3 == 255 {
                    return Err("Invalid base64 byte.".to_string());
                }
                out.push((v2 << 6) | v3);
            }
        }
    }
    Ok(out)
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
    fn edits_existing_text_with_subset_fallback_places_transparent_signature_and_annotations() {
        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");
        let src_pdf = tmp.path().join("draft_contract.pdf");
        let sig_dir = tmp.path().join("sigs");
        let rec_dir = tmp.path().join("recovery");

        // 1. Create a PDF with existing text "Invoice #104 — Status: Unpaid"
        engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                let mut page = doc
                    .pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| e.to_string())?;
                let font = doc.fonts_mut().helvetica();
                let mut txt = PdfPageTextObject::new(
                    &doc,
                    "Invoice #104 - Status: Unpaid",
                    font,
                    PdfPoints::new(14.0),
                )
                .map_err(|e| e.to_string())?;
                txt.translate(PdfPoints::new(72.0), PdfPoints::new(720.0))
                    .map_err(|e| e.to_string())?;
                page.objects_mut()
                    .add_text_object(txt)
                    .map_err(|e| e.to_string())?;
                doc.save_to_file(&src_pdf).map_err(|e| e.to_string())
            })
            .expect("create contract");

        // 2. Test paper-background signature cleaner on synthetic dark ink over white paper
        let mut paper_sig = RgbaImage::from_pixel(120, 50, Rgba([250, 248, 245, 255]));
        for x in 20..100 {
            paper_sig.put_pixel(x, 25, Rgba([15, 25, 95, 255]));
            paper_sig.put_pixel(x, 26, Rgba([15, 25, 95, 255]));
        }
        let mut raw_sig_png = Vec::new();
        PngEncoder::new(&mut raw_sig_png)
            .write_image(paper_sig.as_raw(), 120, 50, ColorType::Rgba8.into())
            .unwrap();

        let cleaned_png = clean_signature_image_bytes(&raw_sig_png).expect("clean sig bg");
        let saved_sig =
            save_signature_png(&sig_dir, "My Signature", &cleaned_png).expect("save sig");
        assert!(saved_sig.png_data_url.starts_with("data:image/png;base64,"));

        // 3. Test crash-recovery draft save/load/privacy guard
        save_editor_recovery_draft(&rec_dir, &src_pdf, false, r#"{"ops":1}"#).expect("save draft");
        assert!(load_editor_recovery_draft(&rec_dir, &src_pdf).is_some());
        clear_editor_recovery_draft(&rec_dir, &src_pdf);
        assert!(load_editor_recovery_draft(&rec_dir, &src_pdf).is_none());

        // 4. Execute full edit commit: cover & replace text, add English + Arabic RTL text boxes,
        //    stamp transparent signature, add Highlight + Arrow!
        let edited_out = tmp.path().join("draft_contract_edited.pdf");
        let req = PdfEditCommitRequest {
            source_path: src_pdf.to_string_lossy().into_owned(),
            password: None,
            added_texts: vec![
                AddedTextBoxOp {
                    page_index: 0,
                    left: 0.12,
                    top: 0.12,
                    width: 0.5,
                    height: 0.05,
                    text: "Invoice #999 - Status: PAID IN FULL".to_string(),
                    font_family: "sans".to_string(),
                    font_size_pts: 14.0,
                    color_hex: "#047857".to_string(),
                    bold: false,
                    italic: false,
                    cover_background_hex: Some("#FFFFFF".to_string()),
                },
                AddedTextBoxOp {
                    page_index: 0,
                    left: 0.12,
                    top: 0.25,
                    width: 0.4,
                    height: 0.08,
                    text: "Approved by Finance Department".to_string(),
                    font_family: "sans".to_string(),
                    font_size_pts: 12.0,
                    color_hex: "#1E293B".to_string(),
                    bold: true,
                    italic: false,
                    cover_background_hex: None,
                },
                AddedTextBoxOp {
                    page_index: 0,
                    left: 0.45,
                    top: 0.34,
                    width: 0.42,
                    height: 0.06,
                    text: "جامعة البحرين 2026".to_string(),
                    font_family: "sans".to_string(),
                    font_size_pts: 14.0,
                    color_hex: "#0F172A".to_string(),
                    bold: false,
                    italic: false,
                    cover_background_hex: None,
                },
            ],
            added_images: vec![AddedImageOp {
                page_index: 0,
                left: 0.12,
                top: 0.40,
                width: 0.25,
                height: 0.08,
                image_source: saved_sig.png_data_url,
                rotation_degrees: 0.0,
                is_signature: true,
            }],
            annotations: vec![
                EditorAnnotationOp::TextMarkup {
                    page_index: 0,
                    markup_type: "highlight".to_string(),
                    left: 0.12,
                    top: 0.12,
                    width: 0.35,
                    height: 0.03,
                    color_hex: "#FACC15".to_string(),
                },
                EditorAnnotationOp::Shape {
                    page_index: 0,
                    shape_type: "arrow".to_string(),
                    start_x: 0.5,
                    start_y: 0.45,
                    end_x: 0.38,
                    end_y: 0.44,
                    stroke_color_hex: "#E11D48".to_string(),
                    fill_color_hex: None,
                    stroke_width_pts: 2.0,
                },
            ],
            form_updates: vec![],
            flatten_forms: false,
        };

        let outcome = execute_commit_pdf_edits(
            &engine,
            &req,
            SaveMode::SaveAsCopy {
                destination_path: edited_out.clone(),
            },
        )
        .expect("commit full pdf edits");
        assert_eq!(outcome.page_count, 1);

        // Verify added English texts are searchable and Arabic RTL text rendered visibly + round-trips logically
        assert_eq!(
            engine
                .search_in_document(&edited_out, "PAID IN FULL", None)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            engine
                .search_in_document(&edited_out, "Approved by Finance", None)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            engine
                .search_in_document(&edited_out, "2026", None)
                .unwrap()
                .len(),
            1
        );
        let overlay = crate::pdf::editable_overlay::inspect_editable_overlay_from_path(&edited_out)
            .expect("inspect overlay");
        assert_eq!(overlay.added_texts[2].text, "جامعة البحرين 2026");

        // Confirm Arabic RTL glyphs rendered dark ink pixels in the right-aligned region of the text box
        let rendered = engine
            .render_page_png(&edited_out, 0, 500, None, None)
            .expect("render edited page");
        let img = image::load_from_memory(&rendered).unwrap().to_rgba8();
        let (rw, rh) = img.dimensions();
        let mut dark_arabic_pixels = 0usize;
        for y in ((0.34 * rh as f32) as u32)..((0.40 * rh as f32) as u32).min(rh) {
            for x in ((0.45 * rw as f32) as u32)..((0.88 * rw as f32) as u32).min(rw) {
                let p = img.get_pixel(x, y).0;
                if p[0] < 120 && p[1] < 120 && p[2] < 120 {
                    dark_arabic_pixels += 1;
                }
            }
        }
        assert!(
            dark_arabic_pixels > 40,
            "expected Arabic RTL vector glyphs to render visible ink pixels, got {dark_arabic_pixels}"
        );
    }

    #[test]
    fn fills_and_flattens_acroforms_samples_scanned_cover_background_and_guards_recovery_privacy() {
        use lopdf::{dictionary, Stream};

        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");
        let rec_dir = tmp.path().join("recovery");

        // Scanned / Image-Only Page Detection, Perimeter Background Sampling,
        // Cover & Text, and Markup Annotations
        let scanned_pdf = tmp.path().join("scanned_receipt.pdf");
        engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                let mut page = doc
                    .pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| e.to_string())?;
                let pw = page.width();
                let ph = page.height();

                // Warm off-white scanned paper tint RGB(244, 239, 230) = #F4EFE6
                let scan_img = DynamicImage::ImageRgba8(RgbaImage::from_pixel(
                    240,
                    340,
                    Rgba([244, 239, 230, 255]),
                ));
                page.objects_mut()
                    .create_image_object(
                        PdfPoints::new(0.0),
                        PdfPoints::new(0.0),
                        &scan_img,
                        Some(pw),
                        Some(ph),
                    )
                    .map_err(|e| e.to_string())?;
                doc.save_to_file(&scanned_pdf).map_err(|e| e.to_string())
            })
            .expect("create scanned pdf");

        let sampled_hex = crate::pdf::text_edit::sample_region_background_hex(
            &engine,
            &scanned_pdf,
            0,
            NormalizedRect {
                left: 0.2,
                top: 0.2,
                width: 0.3,
                height: 0.08,
            },
            None,
        )
        .expect("sample scanned paper background");
        assert_eq!(sampled_hex, "#F4EFE6");

        // Privacy Guard & Fingerprint Invalidation checks on recovery drafts
        save_editor_recovery_draft(&rec_dir, &scanned_pdf, true, r#"{"secret":1}"#)
            .expect("encrypted draft no-op");
        assert!(
            load_editor_recovery_draft(&rec_dir, &scanned_pdf).is_none(),
            "encrypted PDFs must never persist recovery drafts to disk"
        );

        let covered_out = tmp.path().join("scanned_receipt_covered.pdf");
        let cover_req = PdfEditCommitRequest {
            source_path: scanned_pdf.to_string_lossy().into_owned(),
            password: None,
            added_texts: vec![AddedTextBoxOp {
                page_index: 0,
                left: 0.2,
                top: 0.2,
                width: 0.45,
                height: 0.08,
                text: "Corrected Scanned Line #42".to_string(),
                font_family: "serif".to_string(),
                font_size_pts: 13.0,
                color_hex: "#111827".to_string(),
                bold: false,
                italic: true,
                cover_background_hex: Some(sampled_hex),
            }],
            added_images: vec![],
            annotations: vec![
                EditorAnnotationOp::TextMarkup {
                    page_index: 0,
                    markup_type: "underline".to_string(),
                    left: 0.2,
                    top: 0.32,
                    width: 0.3,
                    height: 0.02,
                    color_hex: "#1D4ED8".to_string(),
                },
                EditorAnnotationOp::TextMarkup {
                    page_index: 0,
                    markup_type: "strikeout".to_string(),
                    left: 0.2,
                    top: 0.36,
                    width: 0.3,
                    height: 0.02,
                    color_hex: "#DC2626".to_string(),
                },
                EditorAnnotationOp::FreehandInk {
                    page_index: 0,
                    points: vec![(0.15, 0.50), (0.22, 0.53), (0.30, 0.49)],
                    color_hex: "#047857".to_string(),
                    stroke_width_pts: 2.2,
                },
                EditorAnnotationOp::Shape {
                    page_index: 0,
                    shape_type: "rectangle".to_string(),
                    start_x: 0.15,
                    start_y: 0.60,
                    end_x: 0.40,
                    end_y: 0.70,
                    stroke_color_hex: "#7C3AED".to_string(),
                    fill_color_hex: None,
                    stroke_width_pts: 2.0,
                },
                EditorAnnotationOp::Shape {
                    page_index: 0,
                    shape_type: "ellipse".to_string(),
                    start_x: 0.45,
                    start_y: 0.60,
                    end_x: 0.65,
                    end_y: 0.70,
                    stroke_color_hex: "#D97706".to_string(),
                    fill_color_hex: None,
                    stroke_width_pts: 2.0,
                },
                EditorAnnotationOp::Shape {
                    page_index: 0,
                    shape_type: "line".to_string(),
                    start_x: 0.15,
                    start_y: 0.75,
                    end_x: 0.65,
                    end_y: 0.75,
                    stroke_color_hex: "#0F172A".to_string(),
                    fill_color_hex: None,
                    stroke_width_pts: 1.5,
                },
            ],
            form_updates: vec![],
            flatten_forms: false,
        };

        execute_commit_pdf_edits(
            &engine,
            &cover_req,
            SaveMode::SaveAsCopy {
                destination_path: covered_out.clone(),
            },
        )
        .expect("commit cover & text + all markup shapes");

        assert_eq!(
            engine
                .search_in_document(&covered_out, "Corrected Scanned Line #42", None)
                .unwrap()
                .len(),
            1
        );

        // Interactive AcroForm Inspection, Filling (Text, Checkbox, Combo, Radio),
        // and Form Flattening
        let form_pdf = tmp.path().join("application_form.pdf");
        {
            let mut doc = LoDocument::with_version("1.7");
            let pages_id = doc.new_object_id();
            let page_id = doc.new_object_id();
            let helv_id = doc.add_object(dictionary! {
                "Type" => "Font",
                "Subtype" => "Type1",
                "BaseFont" => "Helvetica",
            });

            // Minimal appearance streams for Checkbox & Radio widgets
            let ap_off_id = doc.add_object(Stream::new(
                dictionary! {
                    "Type" => "XObject",
                    "Subtype" => "Form",
                    "BBox" => vec![0.into(), 0.into(), 16.into(), 16.into()],
                },
                b"q Q".to_vec(),
            ));
            let ap_yes_id = doc.add_object(Stream::new(
                dictionary! {
                    "Type" => "XObject",
                    "Subtype" => "Form",
                    "BBox" => vec![0.into(), 0.into(), 16.into(), 16.into()],
                },
                b"q 0 0 16 16 re f Q".to_vec(),
            ));

            // 1. Text field
            let tx_id = doc.add_object(dictionary! {
                "Type" => "Annot",
                "Subtype" => "Widget",
                "FT" => "Tx",
                "T" => Object::string_literal("ApplicantName"),
                "V" => Object::string_literal(""),
                "DA" => Object::string_literal("/Helv 12 Tf 0 g"),
                "Rect" => vec![72.into(), 700.into(), 280.into(), 724.into()],
                "P" => page_id,
            });

            // 2. Checkbox field
            let cb_id = doc.add_object(dictionary! {
                "Type" => "Annot",
                "Subtype" => "Widget",
                "FT" => "Btn",
                "T" => Object::string_literal("AcceptTerms"),
                "V" => "Off",
                "AS" => "Off",
                "Rect" => vec![72.into(), 660.into(), 88.into(), 676.into()],
                "AP" => dictionary! {
                    "N" => dictionary! {
                        "Yes" => ap_yes_id,
                        "Off" => ap_off_id,
                    }
                },
                "P" => page_id,
            });

            // 3. ComboBox field (/Ff 131072 = Combo flag bit 18)
            let combo_id = doc.add_object(dictionary! {
                "Type" => "Annot",
                "Subtype" => "Widget",
                "FT" => "Ch",
                "Ff" => 131_072i64,
                "T" => Object::string_literal("Country"),
                "V" => Object::string_literal("USA"),
                "Opt" => vec![
                    Object::string_literal("USA"),
                    Object::string_literal("Canada"),
                    Object::string_literal("Germany"),
                ],
                "DA" => Object::string_literal("/Helv 11 Tf 0 g"),
                "Rect" => vec![72.into(), 620.into(), 220.into(), 642.into()],
                "P" => page_id,
            });

            // 4. Radio Button group (/Ff 49152 = Radio + NoToggleToOff)
            let radio_parent_id = doc.new_object_id();
            let r1_id = doc.add_object(dictionary! {
                "Type" => "Annot",
                "Subtype" => "Widget",
                "Parent" => radio_parent_id,
                "AS" => "Basic",
                "Rect" => vec![72.into(), 580.into(), 88.into(), 596.into()],
                "AP" => dictionary! {
                    "N" => dictionary! {
                        "Basic" => ap_yes_id,
                        "Off" => ap_off_id,
                    }
                },
                "P" => page_id,
            });
            let r2_id = doc.add_object(dictionary! {
                "Type" => "Annot",
                "Subtype" => "Widget",
                "Parent" => radio_parent_id,
                "AS" => "Off",
                "Rect" => vec![140.into(), 580.into(), 156.into(), 596.into()],
                "AP" => dictionary! {
                    "N" => dictionary! {
                        "Pro" => ap_yes_id,
                        "Off" => ap_off_id,
                    }
                },
                "P" => page_id,
            });
            doc.objects.insert(
                radio_parent_id,
                Object::Dictionary(dictionary! {
                    "FT" => "Btn",
                    "Ff" => 49_152i64,
                    "T" => Object::string_literal("Tier"),
                    "V" => "Basic",
                    "Kids" => vec![r1_id.into(), r2_id.into()],
                }),
            );

            let content_id = doc.add_object(Stream::new(dictionary! {}, b"BT /Helv 14 Tf 72 760 Td (Application Form) Tj ET".to_vec()));
            doc.objects.insert(
                page_id,
                Object::Dictionary(dictionary! {
                    "Type" => "Page",
                    "Parent" => pages_id,
                    "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
                    "Contents" => content_id,
                    "Resources" => dictionary! {
                        "Font" => dictionary! { "Helv" => helv_id }
                    },
                    "Annots" => vec![tx_id.into(), cb_id.into(), combo_id.into(), r1_id.into(), r2_id.into()],
                }),
            );
            doc.objects.insert(
                pages_id,
                Object::Dictionary(dictionary! {
                    "Type" => "Pages",
                    "Kids" => vec![page_id.into()],
                    "Count" => 1,
                }),
            );
            let acro_id = doc.add_object(dictionary! {
                "Fields" => vec![tx_id.into(), cb_id.into(), combo_id.into(), radio_parent_id.into()],
                "DR" => dictionary! {
                    "Font" => dictionary! { "Helv" => helv_id }
                },
                "DA" => Object::string_literal("/Helv 12 Tf 0 g"),
            });
            let catalog_id = doc.add_object(dictionary! {
                "Type" => "Catalog",
                "Pages" => pages_id,
                "AcroForm" => acro_id,
            });
            doc.trailer.set("Root", catalog_id);
            doc.save(&form_pdf).expect("save synthetic acroform pdf");
        }

        let inspected = inspect_pdf_form_fields(&engine, &form_pdf, None).expect("inspect forms");
        assert_eq!(inspected.len(), 5, "expected 5 interactive widgets");

        // Fill all 4 form field types without flattening
        let filled_pdf = tmp.path().join("application_form_filled.pdf");
        let fill_req = PdfEditCommitRequest {
            source_path: form_pdf.to_string_lossy().into_owned(),
            password: None,
            added_texts: vec![],
            added_images: vec![],
            annotations: vec![],
            form_updates: vec![
                FormFieldUpdateOp {
                    page_index: 0,
                    annotation_index: 0,
                    field_name: "ApplicantName".to_string(),
                    field_kind: "text".to_string(),
                    text_value: Some("Talal LocalPDF".to_string()),
                    checked: None,
                },
                FormFieldUpdateOp {
                    page_index: 0,
                    annotation_index: 1,
                    field_name: "AcceptTerms".to_string(),
                    field_kind: "checkbox".to_string(),
                    text_value: None,
                    checked: Some(true),
                },
                FormFieldUpdateOp {
                    page_index: 0,
                    annotation_index: 2,
                    field_name: "Country".to_string(),
                    field_kind: "combo".to_string(),
                    text_value: Some("Canada".to_string()),
                    checked: None,
                },
                FormFieldUpdateOp {
                    page_index: 0,
                    annotation_index: 4,
                    field_name: "Tier".to_string(),
                    field_kind: "radio".to_string(),
                    text_value: None,
                    checked: Some(true),
                },
            ],
            flatten_forms: false,
        };

        execute_commit_pdf_edits(
            &engine,
            &fill_req,
            SaveMode::SaveAsCopy {
                destination_path: filled_pdf.clone(),
            },
        )
        .expect("commit filled acroform");

        let reinspected =
            inspect_pdf_form_fields(&engine, &filled_pdf, None).expect("reinspect filled forms");
        assert_eq!(reinspected[0].text_value, "Talal LocalPDF");
        assert!(reinspected[1].checked, "checkbox must persist checked=true");
        assert_eq!(reinspected[2].text_value, "Canada");
        assert!(!reinspected[3].checked, "radio 1 must switch to unchecked");
        assert!(reinspected[4].checked, "radio 2 (Pro) must switch to checked");

        // Now save a flattened copy and confirm interactive form widgets are flattened into static content
        let flattened_pdf = tmp.path().join("application_form_flattened.pdf");
        let mut flatten_req = fill_req;
        flatten_req.flatten_forms = true;
        execute_commit_pdf_edits(
            &engine,
            &flatten_req,
            SaveMode::SaveAsCopy {
                destination_path: flattened_pdf.clone(),
            },
        )
        .expect("commit flattened acroform");

        let post_flatten =
            inspect_pdf_form_fields(&engine, &flattened_pdf, None).expect("inspect flattened pdf");
        assert!(
            post_flatten.is_empty(),
            "flattened PDF must have 0 remaining interactive AcroForm widgets"
        );
    }

    #[test]
    fn round_trips_editable_overlay_across_reopen_strip_and_recommit() {
        use crate::pdf::editable_overlay::{
            inspect_editable_overlay_from_path, strip_editable_overlay_from_path,
        };

        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");
        let base_pdf = tmp.path().join("base.pdf");
        let v1_pdf = tmp.path().join("v1.pdf");
        let v2_pdf = tmp.path().join("v2.pdf");

        // Create a simple base PDF with one original line of text
        engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                let mut page = doc
                    .pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| e.to_string())?;
                let font = doc.fonts_mut().helvetica();
                let mut txt = PdfPageTextObject::new(
                    &doc,
                    "Base Document Header",
                    font,
                    PdfPoints::new(14.0),
                )
                .map_err(|e| e.to_string())?;
                txt.translate(PdfPoints::new(72.0), PdfPoints::new(760.0))
                    .map_err(|e| e.to_string())?;
                page.objects_mut()
                    .add_text_object(txt)
                    .map_err(|e| e.to_string())?;
                doc.save_to_file(&base_pdf).map_err(|e| e.to_string())
            })
            .expect("create base pdf");

        // Build a tiny transparent PNG signature data URL
        let sig_rgba = RgbaImage::from_pixel(24, 10, Rgba([15, 23, 42, 255]));
        let mut sig_png = Vec::new();
        PngEncoder::new(&mut sig_png)
            .write_image(sig_rgba.as_raw(), 24, 10, ColorType::Rgba8.into())
            .unwrap();
        let sig_data_url = format!("data:image/png;base64,{}", encode_base64(&sig_png));

        // Save v1 with inserted text, signature, highlight, ink, and shape
        let req_v1 = PdfEditCommitRequest {
            source_path: base_pdf.to_string_lossy().into_owned(),
            password: None,
            added_texts: vec![AddedTextBoxOp {
                page_index: 0,
                left: 0.15,
                top: 0.25,
                width: 0.35,
                height: 0.06,
                text: "First Overlay Note".to_string(),
                font_family: "sans".to_string(),
                font_size_pts: 12.0,
                color_hex: "#0F172A".to_string(),
                bold: false,
                italic: false,
                cover_background_hex: None,
            }],
            added_images: vec![AddedImageOp {
                page_index: 0,
                left: 0.15,
                top: 0.40,
                width: 0.20,
                height: 0.06,
                image_source: sig_data_url.clone(),
                rotation_degrees: 0.0,
                is_signature: true,
            }],
            annotations: vec![
                EditorAnnotationOp::TextMarkup {
                    page_index: 0,
                    markup_type: "highlight".to_string(),
                    left: 0.12,
                    top: 0.10,
                    width: 0.30,
                    height: 0.03,
                    color_hex: "#FACC15".to_string(),
                },
                EditorAnnotationOp::FreehandInk {
                    page_index: 0,
                    points: vec![(0.2, 0.55), (0.3, 0.58)],
                    color_hex: "#DC2626".to_string(),
                    stroke_width_pts: 2.2,
                },
                EditorAnnotationOp::Shape {
                    page_index: 0,
                    shape_type: "rectangle".to_string(),
                    start_x: 0.5,
                    start_y: 0.5,
                    end_x: 0.7,
                    end_y: 0.65,
                    stroke_color_hex: "#1D4ED8".to_string(),
                    fill_color_hex: None,
                    stroke_width_pts: 2.0,
                },
            ],
            form_updates: vec![],
            flatten_forms: false,
        };

        execute_commit_pdf_edits(
            &engine,
            &req_v1,
            SaveMode::SaveAsCopy {
                destination_path: v1_pdf.clone(),
            },
        )
        .expect("commit v1");

        // Verify v1 is searchable (both base text and overlay text)
        assert_eq!(
            engine.search_in_document(&v1_pdf, "Base Document Header", None).unwrap().len(),
            1
        );
        assert_eq!(
            engine.search_in_document(&v1_pdf, "First Overlay Note", None).unwrap().len(),
            1
        );

        // Verify the yellow highlight covers its full rectangle translucently (not collapsed to a sliver)
        let rendered_png = engine
            .render_page_png(&v1_pdf, 0, 400, None, None)
            .expect("render v1 for highlight pixel check");
        let rendered_img = image::load_from_memory(&rendered_png)
            .expect("decode rendered png")
            .to_rgba8();
        let (rw, rh) = rendered_img.dimensions();
        // Highlight spans x=[0.12..0.42], y=[0.10..0.13]; sample left-quarter and right-quarter inside it
        let py = ((0.115 * rh as f32) as u32).min(rh - 1);
        for nx in [0.16f32, 0.27f32, 0.38f32] {
            let px = ((nx * rw as f32) as u32).min(rw - 1);
            let p = rendered_img.get_pixel(px, py).0;
            // On white background, translucent #FACC15 (alpha ~90) produces warm light yellow: R>240, G>230, B<220 (and B>130 proving alpha transparency)
            assert!(
                p[0] > 235 && p[1] > 220 && p[2] < 225 && p[2] > 120,
                "expected translucent yellow highlight pixel at nx={nx}, got rgba={p:?}"
            );
        }

        // Reopen v1: inspect_editable_overlay recovers all inserted items
        let loaded = inspect_editable_overlay_from_path(&v1_pdf).expect("inspect v1 overlay");
        assert_eq!(loaded.added_texts.len(), 1);
        assert_eq!(loaded.added_texts[0].text, "First Overlay Note");
        assert_eq!(loaded.added_images.len(), 1);
        assert!(loaded.added_images[0].is_signature);
        assert_eq!(loaded.annotations.len(), 3);

        // Stripping v1 removes overlay text & managed annotations while keeping base text intact
        let stripped = strip_editable_overlay_from_path(&v1_pdf).expect("strip v1 overlay");
        let stripped_path = tmp.path().join("stripped.pdf");
        fs::write(&stripped_path, &stripped).expect("write stripped");
        assert_eq!(
            engine.search_in_document(&stripped_path, "Base Document Header", None).unwrap().len(),
            1
        );
        assert!(engine
            .search_in_document(&stripped_path, "First Overlay Note", None)
            .unwrap()
            .is_empty());

        // Re-edit v1: move & rename text box, delete highlight & ink, save as v2
        let mut updated_text = loaded.added_texts[0].clone();
        updated_text.left = 0.45;
        updated_text.text = "Moved Updated Overlay".to_string();

        let req_v2 = PdfEditCommitRequest {
            source_path: v1_pdf.to_string_lossy().into_owned(),
            password: None,
            added_texts: vec![updated_text],
            added_images: loaded.added_images,
            annotations: vec![loaded.annotations[2].clone()], // keep only rectangle shape
            form_updates: vec![],
            flatten_forms: false,
        };

        execute_commit_pdf_edits(
            &engine,
            &req_v2,
            SaveMode::SaveAsCopy {
                destination_path: v2_pdf.clone(),
            },
        )
        .expect("commit v2");

        // Old overlay text must be completely replaced, new overlay text searchable, base text intact
        assert_eq!(
            engine.search_in_document(&v2_pdf, "Base Document Header", None).unwrap().len(),
            1
        );
        assert!(engine
            .search_in_document(&v2_pdf, "First Overlay Note", None)
            .unwrap()
            .is_empty());
        assert_eq!(
            engine.search_in_document(&v2_pdf, "Moved Updated Overlay", None).unwrap().len(),
            1
        );

        let loaded_v2 = inspect_editable_overlay_from_path(&v2_pdf).expect("inspect v2 overlay");
        assert_eq!(loaded_v2.added_texts.len(), 1);
        assert_eq!(loaded_v2.added_texts[0].text, "Moved Updated Overlay");
        assert_eq!(loaded_v2.added_images.len(), 1);
        assert_eq!(loaded_v2.annotations.len(), 1);
    }

    #[test]
    fn overlay_strips_local_image_paths_wraps_text_and_prunes_stale_drafts() {
        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");
        let src_pdf = tmp.path().join("wrap_and_img.pdf");
        let out_pdf = tmp.path().join("wrap_and_img_out.pdf");
        let img_file = tmp.path().join("secret_local_stamp_filename.png");

        // Create a 2-page PDF
        engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                for _ in 0..2 {
                    doc.pages_mut()
                        .create_page_at_end(PdfPagePaperSize::a4())
                        .map_err(|e| e.to_string())?;
                }
                doc.save_to_file(&src_pdf).map_err(|e| e.to_string())
            })
            .expect("create 2-page pdf");

        // Write a tiny local PNG file and reference it by local filesystem path
        let mut rgba = RgbaImage::new(16, 16);
        for p in rgba.pixels_mut() {
            *p = Rgba([20, 40, 200, 255]);
        }
        let mut png_bytes = Vec::new();
        PngEncoder::new(&mut png_bytes)
            .write_image(rgba.as_raw(), 16, 16, ColorType::Rgba8.into())
            .expect("encode png");
        fs::write(&img_file, &png_bytes).expect("write png");

        let req = PdfEditCommitRequest {
            source_path: src_pdf.to_string_lossy().into_owned(),
            password: None,
            added_texts: vec![AddedTextBoxOp {
                page_index: 0,
                left: 0.1,
                top: 0.1,
                width: 0.22,
                height: 0.25,
                text: "This is a deliberately long sentence that must wrap cleanly inside the narrow box width".to_string(),
                font_family: "sans".to_string(),
                font_size_pts: 12.0,
                color_hex: "#0F172A".to_string(),
                bold: false,
                italic: false,
                cover_background_hex: None,
            }],
            added_images: vec![
                AddedImageOp {
                    page_index: 0,
                    left: 0.1,
                    top: 0.5,
                    width: 0.15,
                    height: 0.1,
                    image_source: img_file.to_string_lossy().into_owned(),
                    rotation_degrees: 0.0,
                    is_signature: false,
                },
                AddedImageOp {
                    page_index: 1,
                    left: 0.1,
                    top: 0.5,
                    width: 0.15,
                    height: 0.1,
                    image_source: img_file.to_string_lossy().into_owned(),
                    rotation_degrees: 0.0,
                    is_signature: false,
                },
            ],
            annotations: vec![],
            form_updates: vec![],
            flatten_forms: false,
        };

        execute_commit_pdf_edits(
            &engine,
            &req,
            SaveMode::SaveAsCopy {
                destination_path: out_pdf.clone(),
            },
        )
        .expect("commit");

        // 1. Raw PDF bytes must NOT contain the local filesystem path or filename
        let out_bytes = fs::read(&out_pdf).expect("read out pdf");
        let needle = b"secret_local_stamp_filename";
        assert!(
            !out_bytes.windows(needle.len()).any(|w| w == needle),
            "Saved PDF leaked local Windows image path into /PieceInfo"
        );

        // 2. Round-trip overlay inspection hydrates both images back into data URLs
        let inspected =
            crate::pdf::editable_overlay::inspect_editable_overlay_from_path(&out_pdf)
                .expect("inspect");
        assert_eq!(inspected.added_images.len(), 2);
        assert!(inspected.added_images[0]
            .image_source
            .starts_with("data:image/png;base64,"));
        assert_eq!(
            inspected.added_images[0].image_source,
            inspected.added_images[1].image_source
        );

        // 3. Recovery pruning removes orphaned drafts whose source PDF no longer exists
        let rec_dir = tmp.path().join("recovery");
        let ghost_pdf = tmp.path().join("will_be_deleted.pdf");
        fs::copy(&src_pdf, &ghost_pdf).expect("copy ghost");
        save_editor_recovery_draft(&rec_dir, &ghost_pdf, false, "{}").expect("save draft");
        fs::remove_file(&ghost_pdf).expect("delete ghost");
        prune_stale_recovery_drafts(&rec_dir, 14 * 24 * 3600);
        let remaining: Vec<_> = fs::read_dir(&rec_dir)
            .unwrap()
            .flatten()
            .collect();
        assert!(
            remaining.is_empty(),
            "Expected orphaned recovery draft to be pruned"
        );
    }
}
