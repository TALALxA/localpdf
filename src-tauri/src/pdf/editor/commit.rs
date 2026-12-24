//! Edit PDF commit pipeline: renders inserted text boxes, cover masks, images/signatures,
//! freehand ink, shapes, text markups, and AcroForm updates into a verified output PDF.

use crate::fs_safe::transaction::{
    commit_pdf_bytes_safely, SafeSaveError, SafeSaveOutcome, SaveMode,
};
use crate::pdf::common::zeroize_optional_password;
use crate::pdf::editable_overlay::{
    embed_editable_overlay, strip_editable_overlay_from_path, EditableOverlayState,
};
use crate::pdf::editor::base64::decode_base64;
use crate::pdf::editor::forms::{
    apply_lopdf_form_updates_and_need_appearances, apply_pdfium_form_field_update,
    FormFieldUpdateOp,
};
use crate::pdf::engine::PdfEngine;
use crate::pdf::rtl_shaping::prepare_line_for_pdfium;
use crate::pdf::text_edit::{parse_hex_color, FallbackFontLoader, FontFamilyCategory};
use image::DynamicImage;
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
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
    #[serde(default)]
    pub align: Option<String>,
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

    let zero_pwd = zeroize_optional_password(req.password.clone());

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
                    .map_err(|e| crate::pdf::common::friendly_pdfium_error(&e))?
            } else {
                pdfium
                    .load_pdf_from_file(src_path, pwd_ref)
                    .map_err(|e| crate::pdf::common::friendly_pdfium_error(&e))?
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
                    .map_err(|e| crate::pdf::common::friendly_pdfium_error(&e))?;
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

    if let Some(branded) = crate::pdf::common::replace_pdfium_branding_in_bytes(&edited_bytes) {
        edited_bytes = branded;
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

        let text_w = text_obj
            .bounds()
            .map(|b| b.width().value.abs())
            .unwrap_or(0.0);
        let box_inner_w = (right_pts - left_pts - 4.0).max(0.0);
        let effective_align = tb
            .align
            .as_deref()
            .unwrap_or(if shaped.is_rtl { "right" } else { "left" });
        let baseline_x = match effective_align {
            "center" => (left_pts + 2.0 + ((box_inner_w - text_w) / 2.0)).max(left_pts + 2.0),
            "right" => (right_pts - 2.0 - text_w).max(left_pts + 2.0),
            _ => left_pts + 2.0,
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
