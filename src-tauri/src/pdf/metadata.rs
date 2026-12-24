use crate::fs_safe::transaction::{
    commit_pdf_bytes_safely, SafeSaveError, SafeSaveOutcome, SaveMode,
};
use crate::pdf::common::normalize_lopdf_for_save;
use crate::pdf::engine::PdfEngine;
use lopdf::{dictionary, Document as LoDocument, Object, StringFormat};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfMetadataInfo {
    pub path: String,
    pub page_count: u32,
    pub is_encrypted: bool,
    pub title: String,
    pub author: String,
    pub subject: String,
    pub keywords: String,
    pub creator: String,
    pub producer: String,
    pub creation_date: String,
    pub mod_date: String,
    pub has_xmp_metadata: bool,
    pub has_hidden_metadata: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePdfMetadataRequest {
    pub source_path: String,
    pub password: Option<String>,
    pub title: String,
    pub author: String,
    pub subject: String,
    pub keywords: String,
    pub creator: String,
    pub producer: String,
    /// When `true`, removes all Info fields, Catalog `/Metadata` (XMP), and third-party `/PieceInfo`
    /// while preserving `/PieceInfo /LocalPDF` so LocalPDF-edited PDFs remain re-editable.
    pub sanitize_all: bool,
    pub strip_xmp_and_hidden: bool,
    pub replace_original: bool,
    pub destination_path: Option<String>,
}

fn decode_pdf_text_string(obj: &Object) -> String {
    let Ok(bytes) = obj.as_str() else {
        return String::new();
    };
    if bytes.len() >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units).trim().to_string();
    }
    if bytes.len() >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF {
        return String::from_utf8_lossy(&bytes[3..]).trim().to_string();
    }
    String::from_utf8_lossy(bytes).trim().to_string()
}

fn encode_pdf_text_string(value: &str) -> Object {
    if value.is_ascii() {
        Object::String(value.as_bytes().to_vec(), StringFormat::Literal)
    } else {
        let mut bytes = Vec::with_capacity(2 + value.len() * 2);
        bytes.extend_from_slice(&[0xFE, 0xFF]);
        for unit in value.encode_utf16() {
            bytes.extend_from_slice(&unit.to_be_bytes());
        }
        Object::String(bytes, StringFormat::Hexadecimal)
    }
}

fn load_lopdf_with_optional_unlock(
    pdf_engine: &PdfEngine,
    pdf_path: &Path,
    password: Option<String>,
) -> Result<(LoDocument, bool), String> {
    if !pdf_path.is_file() {
        return Err("PDF file does not exist.".to_string());
    }
    let is_enc = crate::pdf::editor::is_pdf_file_encrypted(pdf_path);
    let has_pwd = password.as_deref().map(|s| !s.is_empty()).unwrap_or(false);

    if !is_enc && !has_pwd {
        let raw = fs::read(pdf_path).map_err(|e| format!("Failed to read PDF: {e}"))?;
        if let Ok(doc) = LoDocument::load_mem(&raw) {
            return Ok((doc, false));
        }
    }

    // Decrypt / normalize via PDFium into memory (stripping encryption cleanly via fresh doc copy).
    let (decrypted_bytes, _) =
        crate::pdf::security::decrypt_pdf_to_unencrypted_bytes(pdf_engine, pdf_path, password)?;

    let doc = LoDocument::load_mem(&decrypted_bytes)
        .map_err(|e| format!("Failed to parse PDF structure: {e}"))?;
    Ok((doc, is_enc))
}

fn has_third_party_piece_info(doc: &LoDocument) -> bool {
    if let Ok(catalog) = doc.catalog() {
        if let Ok(pi_obj) = catalog.get(b"PieceInfo") {
            if let Ok((_, Object::Dictionary(pi_dict))) = doc.dereference(pi_obj) {
                if pi_dict.iter().any(|(k, _)| k.as_slice() != b"LocalPDF") {
                    return true;
                }
            }
        }
    }
    for obj in doc.objects.values() {
        if let Object::Dictionary(dict) = obj {
            if dict.get(b"Type").and_then(Object::as_name).ok() == Some(b"Page") {
                if let Ok(pi_obj) = dict.get(b"PieceInfo") {
                    if let Ok((_, Object::Dictionary(pi_dict))) = doc.dereference(pi_obj) {
                        if pi_dict.iter().any(|(k, _)| k.as_slice() != b"LocalPDF") {
                            return true;
                        }
                    }
                }
            }
        }
    }
    false
}

pub fn inspect_pdf_metadata(
    pdf_engine: &PdfEngine,
    pdf_path: &Path,
    password: Option<String>,
) -> Result<PdfMetadataInfo, String> {
    let (doc, is_encrypted) = load_lopdf_with_optional_unlock(pdf_engine, pdf_path, password)?;
    let page_count = doc.get_pages().len() as u32;

    let mut title = String::new();
    let mut author = String::new();
    let mut subject = String::new();
    let mut keywords = String::new();
    let mut creator = String::new();
    let mut producer = String::new();
    let mut creation_date = String::new();
    let mut mod_date = String::new();

    if let Ok(info_obj) = doc.trailer.get(b"Info") {
        if let Ok((_, Object::Dictionary(info_dict))) = doc.dereference(info_obj) {
            if let Ok(v) = info_dict.get(b"Title") {
                title = decode_pdf_text_string(v);
            }
            if let Ok(v) = info_dict.get(b"Author") {
                author = decode_pdf_text_string(v);
            }
            if let Ok(v) = info_dict.get(b"Subject") {
                subject = decode_pdf_text_string(v);
            }
            if let Ok(v) = info_dict.get(b"Keywords") {
                keywords = decode_pdf_text_string(v);
            }
            if let Ok(v) = info_dict.get(b"Creator") {
                creator = decode_pdf_text_string(v);
            }
            if let Ok(v) = info_dict.get(b"Producer") {
                producer = decode_pdf_text_string(v);
            }
            if let Ok(v) = info_dict.get(b"CreationDate") {
                creation_date = decode_pdf_text_string(v);
            }
            if let Ok(v) = info_dict.get(b"ModDate") {
                mod_date = decode_pdf_text_string(v);
            }
        }
    }

    let has_xmp_metadata = doc
        .catalog()
        .map(|cat| cat.has(b"Metadata"))
        .unwrap_or(false);
    let has_hidden_metadata = has_xmp_metadata || has_third_party_piece_info(&doc);

    Ok(PdfMetadataInfo {
        path: pdf_path.to_string_lossy().into_owned(),
        page_count,
        is_encrypted,
        title,
        author,
        subject,
        keywords,
        creator,
        producer,
        creation_date,
        mod_date,
        has_xmp_metadata,
        has_hidden_metadata,
    })
}

pub fn execute_update_pdf_metadata(
    pdf_engine: &PdfEngine,
    req: &UpdatePdfMetadataRequest,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    let source_path = Path::new(&req.source_path);
    let (mut doc, is_encrypted) =
        load_lopdf_with_optional_unlock(pdf_engine, source_path, req.password.clone())
            .map_err(SafeSaveError::io_error)?;

    if is_encrypted && req.replace_original {
        return Err(SafeSaveError::verify_failed(
            "Use Save as Copy for password-protected PDFs so the original stays locked.",
        ));
    }

    let page_count = doc.get_pages().len() as u32;

    if req.sanitize_all {
        doc.trailer.remove(b"Info");
        strip_xmp_and_third_party_piece_info(&mut doc);
    } else {
        let mut info_dict = dictionary! {};
        for (key, val) in [
            ("Title", req.title.trim()),
            ("Author", req.author.trim()),
            ("Subject", req.subject.trim()),
            ("Keywords", req.keywords.trim()),
            ("Creator", req.creator.trim()),
            ("Producer", req.producer.trim()),
        ] {
            if !val.is_empty() {
                info_dict.set(key, encode_pdf_text_string(val));
            }
        }

        if info_dict.is_empty() {
            doc.trailer.remove(b"Info");
        } else {
            let info_id = doc.add_object(Object::Dictionary(info_dict));
            doc.trailer.set("Info", Object::Reference(info_id));
        }

        if req.strip_xmp_and_hidden {
            strip_xmp_and_third_party_piece_info(&mut doc);
        }
    }

    doc.prune_objects();
    normalize_lopdf_for_save(&mut doc);

    let mut out_bytes = Vec::new();
    doc.save_to(&mut out_bytes)
        .map_err(|e| SafeSaveError::io_error(format!("Failed to save updated PDF metadata: {e}")))?;

    let save_mode = if req.replace_original {
        SaveMode::ReplaceOriginal {
            original_path: source_path.to_path_buf(),
        }
    } else {
        let dest = req
            .destination_path
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| SafeSaveError::verify_failed("Destination path is required."))?;
        SaveMode::SaveAsCopy {
            destination_path: PathBuf::from(dest),
        }
    };

    commit_pdf_bytes_safely(&out_bytes, page_count, save_mode, pdf_engine)
}

fn strip_xmp_and_third_party_piece_info(doc: &mut LoDocument) {
    if let Ok(catalog) = doc.catalog_mut() {
        catalog.remove(b"Metadata");
    }

    // Strip third-party /PieceInfo entries while keeping /PieceInfo /LocalPDF intact.
    let ids: Vec<lopdf::ObjectId> = doc.objects.keys().copied().collect();
    for id in ids {
        let pi_ref_or_inline = match doc.objects.get(&id) {
            Some(Object::Dictionary(d)) if d.has(b"PieceInfo") => d.get(b"PieceInfo").ok().cloned(),
            _ => None,
        };
        let Some(pi_obj) = pi_ref_or_inline else {
            continue;
        };

        match pi_obj {
            Object::Reference(pi_id) => {
                let keep_local = match doc.objects.get_mut(&pi_id) {
                    Some(Object::Dictionary(pi_dict)) => {
                        let local = pi_dict.get(b"LocalPDF").ok().cloned();
                        *pi_dict = dictionary! {};
                        if let Some(l) = local {
                            pi_dict.set("LocalPDF", l);
                            true
                        } else {
                            false
                        }
                    }
                    _ => false,
                };
                if !keep_local {
                    if let Some(Object::Dictionary(d)) = doc.objects.get_mut(&id) {
                        d.remove(b"PieceInfo");
                    }
                }
            }
            Object::Dictionary(pi_dict) => {
                let local = pi_dict.get(b"LocalPDF").ok().cloned();
                if let Some(Object::Dictionary(d)) = doc.objects.get_mut(&id) {
                    if let Some(l) = local {
                        let mut clean_pi = dictionary! {};
                        clean_pi.set("LocalPDF", l);
                        d.set("PieceInfo", Object::Dictionary(clean_pi));
                    } else {
                        d.remove(b"PieceInfo");
                    }
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pdfium_render::prelude::*;

    #[test]
    fn updates_unicode_metadata_and_sanitizes_hidden_xmp_cleanly() {
        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");
        let src_pdf = tmp.path().join("meta_src.pdf");

        engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                doc.pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| e.to_string())?;
                doc.save_to_file(&src_pdf).map_err(|e| e.to_string())?;
                Ok(())
            })
            .expect("create pdf");

        // Inject XMP metadata stream
        {
            let mut lo = LoDocument::load(&src_pdf).expect("load");
            let xmp_id = lo.add_object(lopdf::Stream::new(
                dictionary! { "Type" => "Metadata", "Subtype" => "XML" },
                b"<x:xmpmeta>secret-author</x:xmpmeta>".to_vec(),
            ));
            lo.catalog_mut().unwrap().set("Metadata", Object::Reference(xmp_id));
            lo.save(&src_pdf).expect("save with xmp");
        }

        let initial = inspect_pdf_metadata(&engine, &src_pdf, None).expect("inspect initial");
        assert!(initial.has_xmp_metadata);

        // Update metadata (including Arabic title) + strip XMP
        let updated_pdf = tmp.path().join("meta_updated.pdf");
        execute_update_pdf_metadata(
            &engine,
            &UpdatePdfMetadataRequest {
                source_path: src_pdf.to_string_lossy().into_owned(),
                password: None,
                title: "تقرير المشروع 2026".to_string(),
                author: "Talal".to_string(),
                subject: "Quarterly Review".to_string(),
                keywords: "finance, localpdf".to_string(),
                creator: "LocalPDF".to_string(),
                producer: "LocalPDF".to_string(),
                sanitize_all: false,
                strip_xmp_and_hidden: true,
                replace_original: false,
                destination_path: Some(updated_pdf.to_string_lossy().into_owned()),
            },
        )
        .expect("update metadata");

        let after_update = inspect_pdf_metadata(&engine, &updated_pdf, None).expect("inspect updated");
        assert_eq!(after_update.title, "تقرير المشروع 2026");
        assert_eq!(after_update.author, "Talal");
        assert!(!after_update.has_xmp_metadata);

        // Full privacy sanitize
        let clean_pdf = tmp.path().join("meta_clean.pdf");
        execute_update_pdf_metadata(
            &engine,
            &UpdatePdfMetadataRequest {
                source_path: updated_pdf.to_string_lossy().into_owned(),
                password: None,
                title: String::new(),
                author: String::new(),
                subject: String::new(),
                keywords: String::new(),
                creator: String::new(),
                producer: String::new(),
                sanitize_all: true,
                strip_xmp_and_hidden: true,
                replace_original: false,
                destination_path: Some(clean_pdf.to_string_lossy().into_owned()),
            },
        )
        .expect("sanitize metadata");

        let after_clean = inspect_pdf_metadata(&engine, &clean_pdf, None).expect("inspect clean");
        assert!(after_clean.title.is_empty());
        assert!(after_clean.author.is_empty());
        assert!(!after_clean.has_xmp_metadata);
        assert!(!after_clean.has_hidden_metadata);
    }
}
