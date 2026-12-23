use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ColorType, ImageEncoder};
use lopdf::xref::XrefType;
use lopdf::{Dictionary, Document as LoDocument, Object, Stream};
use zeroize::Zeroizing;

/// Wraps a non-empty password in `Zeroizing<String>` so it is wiped from RAM on drop.
pub fn zeroize_optional_password(password: Option<String>) -> Option<Zeroizing<String>> {
    password.filter(|s| !s.is_empty()).map(Zeroizing::new)
}

/// Normalizes a `lopdf::Document` to a classic CrossReferenceTable and strips stale
/// XRefStream keys so saved PDFs remain universally compatible across PDFium, Chrome, and Edge.
pub fn normalize_lopdf_for_save(doc: &mut LoDocument) {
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

/// Dereferences an indirect or direct `lopdf` dictionary.
pub fn resolve_lopdf_dict<'a>(doc: &'a LoDocument, obj: &'a Object) -> Option<&'a Dictionary> {
    match obj {
        Object::Dictionary(d) => Some(d),
        Object::Reference(r) => doc.get_object(*r).ok()?.as_dict().ok(),
        _ => None,
    }
}

/// Dereferences an indirect or direct `lopdf` stream.
pub fn resolve_lopdf_stream<'a>(doc: &'a LoDocument, obj: &'a Object) -> Option<&'a Stream> {
    match obj {
        Object::Stream(s) => Some(s),
        Object::Reference(r) => doc.get_object(*r).ok()?.as_stream().ok(),
        _ => None,
    }
}

/// Encodes an RGBA8 image buffer to PNG using fast compression + `FilterType::Sub`
/// (2-4x faster than `FilterType::Adaptive` for interactive viewport page renders).
pub fn encode_rgba_to_png_fast(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let mut png_buf = Vec::with_capacity((width * height) as usize / 2);
    let encoder = PngEncoder::new_with_quality(
        &mut png_buf,
        CompressionType::Fast,
        FilterType::Sub,
    );
    encoder
        .write_image(rgba, width, height, ColorType::Rgba8.into())
        .map_err(|e| format!("Failed encoding rendered page to PNG: {e}"))?;
    Ok(png_buf)
}
