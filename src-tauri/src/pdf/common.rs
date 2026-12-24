use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ColorType, ImageEncoder};
use lopdf::xref::XrefType;
use lopdf::{Dictionary, Document as LoDocument, Object, Stream, StringFormat};
use pdfium_render::prelude::{PdfiumError, PdfiumInternalError};
use zeroize::Zeroizing;

/// Converts internal PDF engine errors into plain, user-friendly messages without exposing
/// library or enum names.
pub fn friendly_pdfium_error(err: &PdfiumError) -> String {
    match err {
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::PasswordError) => {
            "Incorrect password. Please try again.".to_string()
        }
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::FormatError) => {
            "This file is not a valid or readable PDF.".to_string()
        }
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::FileError) => {
            "Could not read the PDF file.".to_string()
        }
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::SecurityError) => {
            "This PDF uses an unsupported security format.".to_string()
        }
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::PageError) => {
            "Could not read this page from the PDF.".to_string()
        }
        _ => "Unable to process this PDF file.".to_string(),
    }
}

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

fn is_pdfium_branding_value(obj: &Object) -> bool {
    let Ok(bytes) = obj.as_str() else {
        return false;
    };
    let text = if bytes.len() >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else if bytes.len() >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF {
        String::from_utf8_lossy(&bytes[3..]).into_owned()
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };
    text.trim().to_ascii_lowercase().starts_with("pdfium")
}

/// Replaces default `PDFium` values in trailer `/Info` (`/Creator` and `/Producer`) with
/// `LocalPDF`, leaving metadata from other authoring apps and missing `/Info` dictionaries untouched.
/// Returns `true` if any field was updated.
pub fn replace_pdfium_info_branding(doc: &mut LoDocument) -> bool {
    let target_id = match doc.trailer.get(b"Info") {
        Ok(Object::Reference(id)) => Some(*id),
        Ok(Object::Dictionary(_)) => None,
        _ => return false,
    };

    // Inspect values (resolving indirect references cleanly before mutating)
    let mut keys_to_replace: Vec<&'static [u8]> = Vec::new();
    {
        let dict_ref = match target_id {
            Some(id) => doc.objects.get(&id).and_then(|o| o.as_dict().ok()),
            None => doc.trailer.get(b"Info").ok().and_then(|o| o.as_dict().ok()),
        };
        let Some(info_dict) = dict_ref else {
            return false;
        };
        for key in [b"Creator".as_slice(), b"Producer".as_slice()] {
            if let Ok(val) = info_dict.get(key) {
                let resolved = match val {
                    Object::Reference(r) => doc.get_object(*r).ok(),
                    other => Some(other),
                };
                if resolved.is_some_and(is_pdfium_branding_value) {
                    keys_to_replace.push(key);
                }
            }
        }
    }

    if keys_to_replace.is_empty() {
        return false;
    }

    let dict_opt = match target_id {
        Some(id) => doc.objects.get_mut(&id).and_then(|o| o.as_dict_mut().ok()),
        None => doc.trailer.get_mut(b"Info").ok().and_then(|o| o.as_dict_mut().ok()),
    };
    let Some(info_dict) = dict_opt else {
        return false;
    };
    for key in keys_to_replace {
        info_dict.set(
            key,
            Object::String(b"LocalPDF".to_vec(), StringFormat::Literal),
        );
    }
    true
}

/// Rewrites `pdf_bytes` only when trailer `/Info` contains default `PDFium` `/Creator` or
/// `/Producer` values, replacing them with `LocalPDF`. Returns `None` if no rewrite is needed.
pub fn replace_pdfium_branding_in_bytes(pdf_bytes: &[u8]) -> Option<Vec<u8>> {
    let mut doc = LoDocument::load_mem(pdf_bytes).ok()?;
    if !replace_pdfium_info_branding(&mut doc) {
        return None;
    }
    normalize_lopdf_for_save(&mut doc);
    let mut out = Vec::with_capacity(pdf_bytes.len());
    doc.save_to(&mut out).ok()?;
    Some(out)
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

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::dictionary;

    #[test]
    fn replaces_pdfium_branding_without_touching_other_apps_or_missing_info() {
        let mut empty_doc = LoDocument::with_version("1.7");
        assert!(!replace_pdfium_info_branding(&mut empty_doc));
        assert!(empty_doc.trailer.get(b"Info").is_err());

        let mut pdfium_doc = LoDocument::with_version("1.7");
        let info_id = pdfium_doc.add_object(dictionary! {
            "Creator" => Object::String(b"PDFium".to_vec(), StringFormat::Literal),
            "Producer" => Object::String(b"PDFium".to_vec(), StringFormat::Literal),
            "Author" => Object::String(b"Talal".to_vec(), StringFormat::Literal),
        });
        pdfium_doc.trailer.set("Info", Object::Reference(info_id));
        assert!(replace_pdfium_info_branding(&mut pdfium_doc));

        let info = pdfium_doc.get_dictionary(info_id).unwrap();
        assert_eq!(info.get(b"Creator").unwrap().as_str().unwrap(), b"LocalPDF");
        assert_eq!(info.get(b"Producer").unwrap().as_str().unwrap(), b"LocalPDF");
        assert_eq!(info.get(b"Author").unwrap().as_str().unwrap(), b"Talal");

        let mut word_doc = LoDocument::with_version("1.7");
        let word_info_id = word_doc.add_object(dictionary! {
            "Creator" => Object::String(b"Microsoft Word".to_vec(), StringFormat::Literal),
            "Producer" => Object::String(b"PDFium".to_vec(), StringFormat::Literal),
        });
        word_doc.trailer.set("Info", Object::Reference(word_info_id));
        assert!(replace_pdfium_info_branding(&mut word_doc));

        let word_info = word_doc.get_dictionary(word_info_id).unwrap();
        assert_eq!(
            word_info.get(b"Creator").unwrap().as_str().unwrap(),
            b"Microsoft Word"
        );
        assert_eq!(
            word_info.get(b"Producer").unwrap().as_str().unwrap(),
            b"LocalPDF"
        );
    }
}
