//! Stores and removes LocalPDF's editable overlay layer inside standard PDF 1.7 documents.
//!
//! Inserted items (added text boxes, cover-and-text masks, images/signatures, freehand ink,
//! shapes, and text markups) are rendered as standard PDF objects so any PDF viewer displays
//! them identically, while also preserving structured per-page metadata under `/PieceInfo /LocalPDF`
//! so reopening the PDF in LocalPDF lets the user select, move, resize, edit, or delete every
//! inserted item cleanly without duplicating prior layers.

use crate::pdf::annotations_forms::{
    decode_base64, encode_base64, AddedImageOp, AddedTextBoxOp, EditorAnnotationOp,
};
use lopdf::xref::XrefType;
use lopdf::{dictionary, Dictionary, Document as LoDocument, Object, ObjectId, Stream};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::Path;

const PIECE_INFO_APP_KEY: &[u8] = b"LocalPDF";
const PIECE_INFO_ASSET_PREFIX: &str = "localpdf-asset://";
const OVERLAY_XOBJECT_NAME: &[u8] = b"LocalPDFOverlay";
const OVERLAY_GUARD_FLAG: &[u8] = b"LocalPDFOverlayGuard";
const OVERLAY_STREAM_FLAG: &[u8] = b"LocalPDFOverlayStream";
const OVERLAY_MARKER_NEEDLE: &[u8] = b"LocalPDF";
const OBJSTM_NEEDLE: &[u8] = b"/ObjStm";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditableOverlayState {
    #[serde(default)]
    pub added_texts: Vec<AddedTextBoxOp>,
    #[serde(default)]
    pub added_images: Vec<AddedImageOp>,
    #[serde(default)]
    pub annotations: Vec<EditorAnnotationOp>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PageOverlayPayload {
    version: u32,
    #[serde(default)]
    added_texts: Vec<AddedTextBoxOp>,
    #[serde(default)]
    added_images: Vec<AddedImageOp>,
    #[serde(default)]
    annotations: Vec<EditorAnnotationOp>,
}

fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

fn normalize_for_save(doc: &mut LoDocument) {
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
}

fn save_lopdf_to_bytes(doc: &mut LoDocument, capacity_hint: usize) -> Result<Vec<u8>, String> {
    normalize_for_save(doc);
    let mut out = Vec::with_capacity(capacity_hint);
    doc.save_to(&mut out)
        .map_err(|e| format!("Failed writing PDF bytes: {e}"))?;
    Ok(out)
}

/// Reads per-page `/PieceInfo /LocalPDF` editable items from `pdf_path`.
/// Returns an empty state if the PDF has never been edited with LocalPDF or is encrypted.
pub fn inspect_editable_overlay_from_path(pdf_path: &Path) -> Result<EditableOverlayState, String> {
    if !pdf_path.is_file() {
        return Ok(EditableOverlayState::default());
    }
    let bytes = fs::read(pdf_path).map_err(|e| format!("Failed reading PDF: {e}"))?;
    Ok(inspect_editable_overlay_from_bytes(&bytes))
}

pub fn inspect_editable_overlay_from_bytes(pdf_bytes: &[u8]) -> EditableOverlayState {
    if !contains_bytes(pdf_bytes, OVERLAY_MARKER_NEEDLE)
        && !contains_bytes(pdf_bytes, OBJSTM_NEEDLE)
    {
        return EditableOverlayState::default();
    }
    let Ok(doc) = LoDocument::load_mem(pdf_bytes) else {
        return EditableOverlayState::default();
    };

    let mut combined = EditableOverlayState::default();
    let pages = doc.get_pages();

    for (idx, (_page_num, page_id)) in pages.into_iter().enumerate() {
        let Some(payload) = read_page_overlay_payload(&doc, page_id) else {
            continue;
        };
        let page_index = idx as u32;
        for mut tb in payload.added_texts {
            tb.page_index = page_index;
            combined.added_texts.push(tb);
        }
        for mut img in payload.added_images {
            img.page_index = page_index;
            combined.added_images.push(img);
        }
        for mut ann in payload.annotations {
            set_annotation_page_index(&mut ann, page_index);
            combined.annotations.push(ann);
        }
    }

    combined
}

fn set_annotation_page_index(ann: &mut EditorAnnotationOp, page_index: u32) {
    match ann {
        EditorAnnotationOp::TextMarkup {
            page_index: p, ..
        }
        | EditorAnnotationOp::FreehandInk {
            page_index: p, ..
        }
        | EditorAnnotationOp::Shape {
            page_index: p, ..
        } => {
            *p = page_index;
        }
    }
}

fn annotation_page_index(ann: &EditorAnnotationOp) -> u32 {
    match ann {
        EditorAnnotationOp::TextMarkup { page_index, .. }
        | EditorAnnotationOp::FreehandInk { page_index, .. }
        | EditorAnnotationOp::Shape { page_index, .. } => *page_index,
    }
}

fn resolve_dict<'a>(doc: &'a LoDocument, obj: &'a Object) -> Option<&'a Dictionary> {
    match obj {
        Object::Dictionary(d) => Some(d),
        Object::Reference(r) => doc.get_object(*r).ok()?.as_dict().ok(),
        _ => None,
    }
}

fn resolve_stream<'a>(doc: &'a LoDocument, obj: &'a Object) -> Option<&'a Stream> {
    match obj {
        Object::Stream(s) => Some(s),
        Object::Reference(r) => doc.get_object(*r).ok()?.as_stream().ok(),
        _ => None,
    }
}

fn detect_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        "image/png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "image/png"
    }
}

fn read_image_source_bytes(source: &str) -> Option<Vec<u8>> {
    let trimmed = source.trim();
    if let Some(b64_idx) = trimmed.find(";base64,") {
        decode_base64(&trimmed[b64_idx + 8..]).ok()
    } else if !trimmed.is_empty() && !trimmed.starts_with(PIECE_INFO_ASSET_PREFIX) {
        fs::read(Path::new(trimmed)).ok()
    } else {
        None
    }
}

fn read_page_overlay_payload(doc: &LoDocument, page_id: ObjectId) -> Option<PageOverlayPayload> {
    let page_dict = doc.get_object(page_id).ok()?.as_dict().ok()?;
    let piece_info = resolve_dict(doc, page_dict.get(b"PieceInfo").ok()?)?;
    let app_dict = resolve_dict(doc, piece_info.get(PIECE_INFO_APP_KEY).ok()?)?;
    let private_stream = resolve_stream(doc, app_dict.get(b"Private").ok()?)?;

    let raw = if private_stream.dict.has(b"Filter") {
        private_stream.decompressed_content().ok()?
    } else {
        private_stream.content.clone()
    };
    let mut payload = serde_json::from_slice::<PageOverlayPayload>(&raw).ok()?;

    // Hydrate deduplicated binary image assets referenced by `localpdf-asset://...`
    if let Some(assets_dict) = app_dict
        .get(b"Assets")
        .ok()
        .and_then(|obj| resolve_dict(doc, obj))
    {
        for img in &mut payload.added_images {
            if let Some(asset_key) = img.image_source.strip_prefix(PIECE_INFO_ASSET_PREFIX) {
                if let Some(asset_stream) = assets_dict
                    .get(asset_key.as_bytes())
                    .ok()
                    .and_then(|obj| resolve_stream(doc, obj))
                {
                    let bytes = if asset_stream.dict.has(b"Filter") {
                        asset_stream.decompressed_content().ok()
                    } else {
                        Some(asset_stream.content.clone())
                    };
                    if let Some(img_bytes) = bytes {
                        let mime = detect_image_mime(&img_bytes);
                        img.image_source =
                            format!("data:{mime};base64,{}", encode_base64(&img_bytes));
                    }
                }
            }
        }
    }

    Some(payload)
}

/// Strips any LocalPDF editable overlay XObjects and `/PieceInfo /LocalPDF`
/// entries from `pdf_bytes`. Returns `None` if the document contains no LocalPDF overlay.
pub fn strip_editable_overlay_from_bytes(pdf_bytes: &[u8]) -> Option<Vec<u8>> {
    if !contains_bytes(pdf_bytes, OVERLAY_MARKER_NEEDLE)
        && !contains_bytes(pdf_bytes, OBJSTM_NEEDLE)
    {
        return None;
    }
    let mut doc = LoDocument::load_mem(pdf_bytes).ok()?;
    let page_ids: Vec<ObjectId> = doc.get_pages().into_values().collect();
    let mut changed = false;

    for page_id in page_ids {
        if strip_page_piece_info(&mut doc, page_id) {
            changed = true;
        }
        if strip_page_overlay_contents(&mut doc, page_id) {
            changed = true;
        }
        if strip_page_overlay_xobject(&mut doc, page_id) {
            changed = true;
        }
    }

    if !changed {
        return None;
    }

    doc.prune_objects();
    save_lopdf_to_bytes(&mut doc, pdf_bytes.len()).ok()
}

pub fn strip_editable_overlay_from_path(pdf_path: &Path) -> Option<Vec<u8>> {
    let bytes = fs::read(pdf_path).ok()?;
    strip_editable_overlay_from_bytes(&bytes)
}

fn strip_page_piece_info(doc: &mut LoDocument, page_id: ObjectId) -> bool {
    let piece_entry = doc
        .get_object(page_id)
        .and_then(Object::as_dict)
        .ok()
        .and_then(|d| d.get(b"PieceInfo").ok())
        .cloned();

    let Some(entry) = piece_entry else {
        return false;
    };

    match entry {
        Object::Dictionary(mut pi_dict) => {
            if pi_dict.remove(PIECE_INFO_APP_KEY).is_none() {
                return false;
            }
            if let Ok(page_dict) = doc.get_object_mut(page_id).and_then(Object::as_dict_mut) {
                if pi_dict.is_empty() {
                    page_dict.remove(b"PieceInfo");
                } else {
                    page_dict.set("PieceInfo", Object::Dictionary(pi_dict));
                }
            }
            true
        }
        Object::Reference(pi_ref) => {
            let mut pi_dict = match doc.get_object(pi_ref).and_then(Object::as_dict) {
                Ok(d) => d.clone(),
                Err(_) => return false,
            };
            if pi_dict.remove(PIECE_INFO_APP_KEY).is_none() {
                return false;
            }
            if let Ok(page_dict) = doc.get_object_mut(page_id).and_then(Object::as_dict_mut) {
                if pi_dict.is_empty() {
                    page_dict.remove(b"PieceInfo");
                } else {
                    page_dict.set("PieceInfo", Object::Dictionary(pi_dict));
                }
            }
            true
        }
        _ => false,
    }
}

fn is_overlay_content_stream(doc: &LoDocument, obj: &Object) -> bool {
    let Some(stream) = resolve_stream(doc, obj) else {
        return false;
    };
    stream.dict.has(OVERLAY_GUARD_FLAG) || stream.dict.has(OVERLAY_STREAM_FLAG)
}

fn strip_page_overlay_contents(doc: &mut LoDocument, page_id: ObjectId) -> bool {
    let contents_obj = doc
        .get_object(page_id)
        .and_then(Object::as_dict)
        .ok()
        .and_then(|d| d.get(b"Contents").ok())
        .cloned();

    let Some(contents) = contents_obj else {
        return false;
    };

    match contents {
        Object::Reference(r) => {
            if !is_overlay_content_stream(doc, &Object::Reference(r)) {
                return false;
            }
            if let Ok(page_dict) = doc.get_object_mut(page_id).and_then(Object::as_dict_mut) {
                page_dict.remove(b"Contents");
            }
            true
        }
        Object::Array(arr) => {
            let orig_len = arr.len();
            let kept: Vec<Object> = arr
                .into_iter()
                .filter(|item| !is_overlay_content_stream(doc, item))
                .collect();
            if kept.len() == orig_len {
                return false;
            }
            if let Ok(page_dict) = doc.get_object_mut(page_id).and_then(Object::as_dict_mut) {
                if kept.is_empty() {
                    page_dict.remove(b"Contents");
                } else if kept.len() == 1 {
                    page_dict.set("Contents", kept.into_iter().next().unwrap());
                } else {
                    page_dict.set("Contents", Object::Array(kept));
                }
            }
            true
        }
        _ => false,
    }
}

fn strip_page_overlay_xobject(doc: &mut LoDocument, page_id: ObjectId) -> bool {
    let res_obj = doc
        .get_object(page_id)
        .and_then(Object::as_dict)
        .ok()
        .and_then(|d| d.get(b"Resources").ok())
        .cloned();

    let Some(res_entry) = res_obj else {
        return false;
    };

    let mut res_dict = match resolve_dict(doc, &res_entry) {
        Some(d) => d.clone(),
        None => return false,
    };

    let xobj_entry = match res_dict.get(b"XObject").ok().cloned() {
        Some(x) => x,
        None => return false,
    };

    let mut xobj_dict = match resolve_dict(doc, &xobj_entry) {
        Some(d) => d.clone(),
        None => return false,
    };

    if xobj_dict.remove(OVERLAY_XOBJECT_NAME).is_none() {
        return false;
    }

    if xobj_dict.is_empty() {
        res_dict.remove(b"XObject");
    } else {
        res_dict.set("XObject", Object::Dictionary(xobj_dict));
    }

    if let Ok(page_dict) = doc.get_object_mut(page_id).and_then(Object::as_dict_mut) {
        page_dict.set("Resources", Object::Dictionary(res_dict));
    }
    true
}

/// Embeds rendered overlay pages as `/LocalPDFOverlay` Form XObjects and writes
/// per-page `/PieceInfo /LocalPDF` round-trip metadata.
pub fn embed_editable_overlay(
    base_pdf_bytes: &[u8],
    overlay_pdf_bytes: &[u8],
    state: &EditableOverlayState,
) -> Result<Vec<u8>, String> {
    let mut base_doc = LoDocument::load_mem(base_pdf_bytes)
        .map_err(|e| format!("Failed loading base PDF for overlay embed: {e}"))?;

    let base_page_ids: Vec<ObjectId> = base_doc.get_pages().into_values().collect();

    // 1. Embed visual overlay pages (added texts, cover masks, images/signatures, markups, ink, shapes)
    // Share `id_map` across pages so fonts and image XObjects are embedded once per document.
    let overlay_doc = LoDocument::load_mem(overlay_pdf_bytes)
        .map_err(|e| format!("Failed loading rendered overlay PDF: {e}"))?;
    let overlay_page_ids: Vec<ObjectId> = overlay_doc.get_pages().into_values().collect();
    let mut shared_id_map: HashMap<ObjectId, ObjectId> = HashMap::new();

    for (p_idx, &base_page_id) in base_page_ids.iter().enumerate() {
        let Some(&ov_page_id) = overlay_page_ids.get(p_idx) else {
            continue;
        };
        let content_bytes = overlay_doc.get_page_content(ov_page_id).unwrap_or_default();
        if content_bytes.iter().all(|b| b.is_ascii_whitespace()) {
            continue;
        }
        embed_single_page_xobject(
            &mut base_doc,
            base_page_id,
            &overlay_doc,
            ov_page_id,
            content_bytes,
            &mut shared_id_map,
        )?;
    }

    // 2. Write per-page `/PieceInfo /LocalPDF` JSON streams for round-trip re-editing.
    // Binary image payloads are deduplicated once per document in `/Assets` so no local
    // Windows file paths or duplicated Base64 blobs are stored in the PDF.
    let mut texts_by_page: HashMap<u32, Vec<AddedTextBoxOp>> = HashMap::new();
    for tb in &state.added_texts {
        if tb.text.trim().is_empty() && tb.cover_background_hex.is_none() {
            continue;
        }
        texts_by_page.entry(tb.page_index).or_default().push(tb.clone());
    }
    let mut images_by_page: HashMap<u32, Vec<AddedImageOp>> = HashMap::new();
    for img in &state.added_images {
        images_by_page
            .entry(img.page_index)
            .or_default()
            .push(img.clone());
    }
    let mut annots_by_page: HashMap<u32, Vec<EditorAnnotationOp>> = HashMap::new();
    for ann in &state.annotations {
        annots_by_page
            .entry(annotation_page_index(ann))
            .or_default()
            .push(ann.clone());
    }

    let mut shared_image_assets: HashMap<String, ObjectId> = HashMap::new();

    for (p_idx, &base_page_id) in base_page_ids.iter().enumerate() {
        let p_u32 = p_idx as u32;
        let p_texts = texts_by_page.remove(&p_u32).unwrap_or_default();
        let mut p_images = images_by_page.remove(&p_u32).unwrap_or_default();
        let p_annots = annots_by_page.remove(&p_u32).unwrap_or_default();
        if p_texts.is_empty() && p_images.is_empty() && p_annots.is_empty() {
            continue;
        }

        let mut page_assets = Dictionary::new();
        for img in &mut p_images {
            if let Some(raw_bytes) = read_image_source_bytes(&img.image_source) {
                let mut hasher = Sha256::new();
                hasher.update(&raw_bytes);
                let digest = hasher.finalize();
                let hex: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
                let asset_key = format!("img_{hex}");
                let asset_id = *shared_image_assets.entry(asset_key.clone()).or_insert_with(|| {
                    let mut stream = Stream::new(dictionary! {}, raw_bytes);
                    let _ = stream.compress();
                    base_doc.add_object(Object::Stream(stream))
                });
                page_assets.set(asset_key.as_bytes(), Object::Reference(asset_id));
                img.image_source = format!("{PIECE_INFO_ASSET_PREFIX}{asset_key}");
            }
        }

        let payload = PageOverlayPayload {
            version: 1,
            added_texts: p_texts,
            added_images: p_images,
            annotations: p_annots,
        };
        let json_bytes = serde_json::to_vec(&payload)
            .map_err(|e| format!("Failed serializing editable overlay metadata: {e}"))?;

        let mut private_stream = Stream::new(dictionary! {}, json_bytes);
        let _ = private_stream.compress();
        let stream_id = base_doc.add_object(Object::Stream(private_stream));

        let mut piece_info = base_doc
            .get_object(base_page_id)
            .and_then(Object::as_dict)
            .ok()
            .and_then(|d| d.get(b"PieceInfo").ok())
            .and_then(|obj| resolve_dict(&base_doc, obj))
            .cloned()
            .unwrap_or_default();

        let mut app_dict = dictionary! {
            "Private" => stream_id,
        };
        if !page_assets.is_empty() {
            app_dict.set("Assets", Object::Dictionary(page_assets));
        }
        piece_info.set(PIECE_INFO_APP_KEY, Object::Dictionary(app_dict));

        if let Ok(page_dict) = base_doc
            .get_object_mut(base_page_id)
            .and_then(Object::as_dict_mut)
        {
            page_dict.set("PieceInfo", Object::Dictionary(piece_info));
        }
    }

    save_lopdf_to_bytes(&mut base_doc, base_pdf_bytes.len() + 4096)
}

fn embed_single_page_xobject(
    base_doc: &mut LoDocument,
    base_page_id: ObjectId,
    overlay_doc: &LoDocument,
    overlay_page_id: ObjectId,
    overlay_content_bytes: Vec<u8>,
    id_map: &mut HashMap<ObjectId, ObjectId>,
) -> Result<(), String> {
    // Copy overlay page `/Resources` recursively into `base_doc`
    let ov_resources = overlay_doc
        .get_object(overlay_page_id)
        .and_then(Object::as_dict)
        .ok()
        .and_then(|d| d.get(b"Resources").ok())
        .and_then(|r| resolve_dict(overlay_doc, r))
        .cloned()
        .unwrap_or_default();
    let remapped_resources =
        copy_object_recursive(overlay_doc, base_doc, &Object::Dictionary(ov_resources), id_map);

    // Overlay page MediaBox gives visual `(w, h)`
    let ov_box = read_inherited_box(overlay_doc, overlay_page_id, b"MediaBox")
        .unwrap_or([0.0, 0.0, 595.0, 842.0]);
    let visual_w = (ov_box[2] - ov_box[0]).abs().max(1.0);
    let visual_h = (ov_box[3] - ov_box[1]).abs().max(1.0);

    let mut form_stream = Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Form",
            "FormType" => 1i64,
            "BBox" => vec![0.0f32.into(), 0.0f32.into(), visual_w.into(), visual_h.into()],
            "Resources" => remapped_resources,
        },
        overlay_content_bytes,
    );
    let _ = form_stream.compress();
    let form_xobj_id = base_doc.add_object(Object::Stream(form_stream));

    // Attach `/LocalPDFOverlay` to a page-local `/Resources /XObject` dictionary
    let mut base_resources = read_inherited_resources(base_doc, base_page_id);
    let mut xobj_dict = base_resources
        .get(b"XObject")
        .ok()
        .and_then(|obj| resolve_dict(base_doc, obj))
        .cloned()
        .unwrap_or_default();
    xobj_dict.set(OVERLAY_XOBJECT_NAME, Object::Reference(form_xobj_id));
    base_resources.set("XObject", Object::Dictionary(xobj_dict));

    // Compute CTM mapping visual `(0..visual_w, 0..visual_h)` onto base page's CropBox/MediaBox + Rotate
    let base_box = read_inherited_box(base_doc, base_page_id, b"CropBox")
        .or_else(|| read_inherited_box(base_doc, base_page_id, b"MediaBox"))
        .unwrap_or([0.0, 0.0, visual_w, visual_h]);
    let lx = base_box[0].min(base_box[2]);
    let ly = base_box[1].min(base_box[3]);
    let ux = base_box[0].max(base_box[2]);
    let uy = base_box[1].max(base_box[3]);
    let rot = read_inherited_rotate(base_doc, base_page_id).rem_euclid(360);

    let (a, b, c, d, e, f) = match rot {
        90 => (0.0f32, 1.0f32, -1.0f32, 0.0f32, ux, ly),
        180 => (-1.0, 0.0, 0.0, -1.0, ux, uy),
        270 => (0.0, -1.0, 1.0, 0.0, lx, uy),
        _ => (1.0, 0.0, 0.0, 1.0, lx, ly),
    };

    let guard_stream = Stream::new(dictionary! { OVERLAY_GUARD_FLAG => true }, b"q\n".to_vec());
    let guard_id = base_doc.add_object(Object::Stream(guard_stream));

    let invoke_cmd = format!(
        "Q\nq {a:.6} {b:.6} {c:.6} {d:.6} {e:.6} {f:.6} cm /LocalPDFOverlay Do Q\n"
    );
    let invoke_stream = Stream::new(
        dictionary! { OVERLAY_STREAM_FLAG => true },
        invoke_cmd.into_bytes(),
    );
    let invoke_id = base_doc.add_object(Object::Stream(invoke_stream));

    let orig_contents = base_doc
        .get_object(base_page_id)
        .and_then(Object::as_dict)
        .ok()
        .and_then(|d| d.get(b"Contents").ok())
        .cloned();

    let mut new_contents: Vec<Object> = Vec::new();
    new_contents.push(Object::Reference(guard_id));
    match orig_contents {
        Some(Object::Reference(r)) => new_contents.push(Object::Reference(r)),
        Some(Object::Array(arr)) => new_contents.extend(arr),
        _ => {}
    }
    new_contents.push(Object::Reference(invoke_id));

    if let Ok(page_dict) = base_doc
        .get_object_mut(base_page_id)
        .and_then(Object::as_dict_mut)
    {
        page_dict.set("Resources", Object::Dictionary(base_resources));
        page_dict.set("Contents", Object::Array(new_contents));
    }

    Ok(())
}

fn copy_object_recursive(
    src: &LoDocument,
    dst: &mut LoDocument,
    obj: &Object,
    id_map: &mut HashMap<ObjectId, ObjectId>,
) -> Object {
    match obj {
        Object::Reference(src_id) => {
            if let Some(&mapped) = id_map.get(src_id) {
                return Object::Reference(mapped);
            }
            let dst_id = dst.new_object_id();
            id_map.insert(*src_id, dst_id);
            if let Ok(src_obj) = src.get_object(*src_id) {
                let cloned = copy_object_recursive(src, dst, src_obj, id_map);
                dst.objects.insert(dst_id, cloned);
            } else {
                dst.objects.insert(dst_id, Object::Null);
            }
            Object::Reference(dst_id)
        }
        Object::Array(arr) => Object::Array(
            arr.iter()
                .map(|item| copy_object_recursive(src, dst, item, id_map))
                .collect(),
        ),
        Object::Dictionary(dict) => {
            let mut out = Dictionary::new();
            for (k, v) in dict.iter() {
                out.set(k.clone(), copy_object_recursive(src, dst, v, id_map));
            }
            Object::Dictionary(out)
        }
        Object::Stream(stream) => {
            let mut dict = Dictionary::new();
            for (k, v) in stream.dict.iter() {
                dict.set(k.clone(), copy_object_recursive(src, dst, v, id_map));
            }
            Object::Stream(Stream {
                dict,
                content: stream.content.clone(),
                allows_compression: stream.allows_compression,
                start_position: None,
            })
        }
        other => other.clone(),
    }
}

fn read_inherited_resources(doc: &LoDocument, page_id: ObjectId) -> Dictionary {
    let mut cur = Some(page_id);
    let mut guard = 0;
    while let Some(oid) = cur {
        guard += 1;
        if guard > 32 {
            break;
        }
        let Ok(dict) = doc.get_object(oid).and_then(Object::as_dict) else {
            break;
        };
        if let Ok(res_obj) = dict.get(b"Resources") {
            if let Some(res_dict) = resolve_dict(doc, res_obj) {
                return res_dict.clone();
            }
        }
        cur = dict.get(b"Parent").and_then(Object::as_reference).ok();
    }
    Dictionary::new()
}

fn read_inherited_box(doc: &LoDocument, page_id: ObjectId, key: &[u8]) -> Option<[f32; 4]> {
    let mut cur = Some(page_id);
    let mut guard = 0;
    while let Some(oid) = cur {
        guard += 1;
        if guard > 32 {
            break;
        }
        let dict = doc.get_object(oid).and_then(Object::as_dict).ok()?;
        if let Ok(obj) = dict.get(key) {
            let arr = match obj {
                Object::Array(a) => Some(a),
                Object::Reference(r) => doc.get_object(*r).ok().and_then(|o| o.as_array().ok()),
                _ => None,
            };
            if let Some(a) = arr {
                if a.len() == 4 {
                    let nums: Option<Vec<f32>> = a.iter().map(object_as_f32).collect();
                    if let Some(v) = nums {
                        return Some([v[0], v[1], v[2], v[3]]);
                    }
                }
            }
        }
        cur = dict.get(b"Parent").and_then(Object::as_reference).ok();
    }
    None
}

fn read_inherited_rotate(doc: &LoDocument, page_id: ObjectId) -> i32 {
    let mut cur = Some(page_id);
    let mut guard = 0;
    while let Some(oid) = cur {
        guard += 1;
        if guard > 32 {
            break;
        }
        let Ok(dict) = doc.get_object(oid).and_then(Object::as_dict) else {
            break;
        };
        if let Ok(rot) = dict.get(b"Rotate").and_then(Object::as_i64) {
            return rot as i32;
        }
        cur = dict.get(b"Parent").and_then(Object::as_reference).ok();
    }
    0
}

fn object_as_f32(obj: &Object) -> Option<f32> {
    match obj {
        Object::Real(r) => Some(*r),
        Object::Integer(i) => Some(*i as f32),
        _ => None,
    }
}
