use crate::fs_safe::transaction::{
    commit_pdf_bytes_safely, commit_pdf_bytes_safely_with_password, SafeSaveError,
    SafeSaveOutcome, SaveMode,
};
use crate::pdf::common::{
    friendly_pdfium_error, normalize_lopdf_for_save, zeroize_optional_password,
};
use crate::pdf::engine::PdfEngine;
use aes::cipher::block_padding::{NoPadding, Pkcs7};
use aes::cipher::{BlockEncrypt, BlockEncryptMut, KeyInit, KeyIvInit};
use aes::{Aes128, Aes256};
use lopdf::{dictionary, Document as LoDocument, Object, StringFormat};
use pdfium_render::prelude::PdfDocumentMetadataTagType;
use serde::Deserialize;
use sha2::{Digest, Sha256, Sha384, Sha512};
use std::fs;
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

type Aes128CbcEnc = cbc::Encryptor<Aes128>;
type Aes256CbcEnc = cbc::Encryptor<Aes256>;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtectPdfRequest {
    pub source_path: String,
    /// Current password if the source PDF is already password-protected.
    pub existing_password: Option<String>,
    /// Required password to open the output PDF.
    pub user_password: String,
    pub replace_original: bool,
    pub destination_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlockPdfRequest {
    pub source_path: String,
    pub password: String,
    pub replace_original: bool,
    pub destination_path: Option<String>,
}

fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).map_err(|e| format!("System RNG failure: {e}"))?;
    Ok(buf)
}

fn truncate_password_bytes(pw: &str) -> &[u8] {
    let bytes = pw.as_bytes();
    if bytes.len() <= 127 {
        bytes
    } else {
        &bytes[..127]
    }
}

/// ISO 32000-2 Algorithm 2.B (hardened SHA-256/384/512 + AES-128-CBC iterative hash for R=6).
fn compute_hash_r6(password: &[u8], salt: &[u8; 8], u_key: &[u8]) -> [u8; 32] {
    let mut initial = Vec::with_capacity(password.len() + 8 + u_key.len());
    initial.extend_from_slice(password);
    initial.extend_from_slice(salt);
    initial.extend_from_slice(u_key);
    let mut k: Vec<u8> = Sha256::digest(&initial).to_vec();

    let mut round: usize = 0;
    loop {
        let block_len = password.len() + k.len() + u_key.len();
        let mut k1 = Vec::with_capacity(block_len * 64);
        for _ in 0..64 {
            k1.extend_from_slice(password);
            k1.extend_from_slice(&k);
            k1.extend_from_slice(u_key);
        }

        // Encrypt k1 with AES-128-CBC (no padding; length is always a multiple of 64 bytes).
        let enc = Aes128CbcEnc::new_from_slices(&k[0..16], &k[16..32])
            .expect("valid 16-byte AES-128 key and IV");
        let e = enc
            .encrypt_padded_vec_mut::<NoPadding>(&k1);

        let first16: [u8; 16] = e[0..16].try_into().expect("e has at least 16 bytes");
        let selector = (u128::from_be_bytes(first16) % 3) as u8;
        k = match selector {
            0 => Sha256::digest(&e).to_vec(),
            1 => Sha384::digest(&e).to_vec(),
            _ => Sha512::digest(&e).to_vec(),
        };

        let last_byte = *e.last().expect("e is non-empty") as usize;
        round += 1;
        if round >= 64 && last_byte <= round.saturating_sub(32) {
            break;
        }
    }

    let mut out = [0u8; 32];
    out.copy_from_slice(&k[0..32]);
    out
}

fn aes256_cbc_encrypt_with_random_iv(file_key: &[u8; 32], plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let iv = random_bytes::<16>()?;
    let enc = Aes256CbcEnc::new_from_slices(file_key, &iv)
        .map_err(|e| format!("AES-256-CBC init error: {e}"))?;
    let ct = enc.encrypt_padded_vec_mut::<Pkcs7>(plaintext);
    let mut out = Vec::with_capacity(16 + ct.len());
    out.extend_from_slice(&iv);
    out.extend_from_slice(&ct);
    Ok(out)
}

fn encrypt_object_recursive(obj: &mut Object, file_key: &[u8; 32]) -> Result<(), String> {
    match obj {
        Object::String(bytes, fmt) => {
            let enc = aes256_cbc_encrypt_with_random_iv(file_key, bytes)?;
            *bytes = enc;
            *fmt = StringFormat::Hexadecimal;
        }
        Object::Array(items) => {
            for item in items.iter_mut() {
                encrypt_object_recursive(item, file_key)?;
            }
        }
        Object::Dictionary(dict) => {
            for (_, val) in dict.iter_mut() {
                encrypt_object_recursive(val, file_key)?;
            }
        }
        Object::Stream(stream) => {
            for (_, val) in stream.dict.iter_mut() {
                encrypt_object_recursive(val, file_key)?;
            }
            let enc = aes256_cbc_encrypt_with_random_iv(file_key, &stream.content)?;
            stream.dict.set("Length", enc.len() as i64);
            stream.content = enc;
        }
        _ => {}
    }
    Ok(())
}

/// Encrypts a `lopdf::Document` in place using ISO 32000-2 AES-256 (`V=5`, `R=6`, `AESV3`)
/// with all standard permissions enabled once unlocked with the password.
pub fn encrypt_lopdf_aes256(doc: &mut LoDocument, password: &str) -> Result<(), String> {
    normalize_lopdf_for_save(doc);

    let file_key = Zeroizing::new(random_bytes::<32>()?);
    let pw_bytes = truncate_password_bytes(password);

    // Algorithm 8: U (48 bytes) & UE (32 bytes)
    let u_val_salt = random_bytes::<8>()?;
    let u_key_salt = random_bytes::<8>()?;
    let u_hash = compute_hash_r6(pw_bytes, &u_val_salt, &[]);
    let mut u_entry = Vec::with_capacity(48);
    u_entry.extend_from_slice(&u_hash);
    u_entry.extend_from_slice(&u_val_salt);
    u_entry.extend_from_slice(&u_key_salt);

    let ue_key = Zeroizing::new(compute_hash_r6(pw_bytes, &u_key_salt, &[]));
    let ue_enc = Aes256CbcEnc::new_from_slices(ue_key.as_slice(), &[0u8; 16])
        .map_err(|_| "Could not protect this PDF.".to_string())?;
    let ue_entry = ue_enc.encrypt_padded_vec_mut::<NoPadding>(file_key.as_slice());

    // Algorithm 9: O (48 bytes) & OE (32 bytes)
    let o_val_salt = random_bytes::<8>()?;
    let o_key_salt = random_bytes::<8>()?;
    let o_hash = compute_hash_r6(pw_bytes, &o_val_salt, &u_entry);
    let mut o_entry = Vec::with_capacity(48);
    o_entry.extend_from_slice(&o_hash);
    o_entry.extend_from_slice(&o_val_salt);
    o_entry.extend_from_slice(&o_key_salt);

    let oe_key = Zeroizing::new(compute_hash_r6(pw_bytes, &o_key_salt, &u_entry));
    let oe_enc = Aes256CbcEnc::new_from_slices(oe_key.as_slice(), &[0u8; 16])
        .map_err(|_| "Could not protect this PDF.".to_string())?;
    let oe_entry = oe_enc.encrypt_padded_vec_mut::<NoPadding>(file_key.as_slice());

    // Algorithm 10: Perms (16 bytes, AES-256-ECB) with all permissions allowed (`P = -4`).
    let p_value: i32 = -4;
    let perms_u64 = (0xFFFF_FFFFu64 << 32) | (p_value as u32 as u64);
    let mut perms_block = [0u8; 16];
    perms_block[0..8].copy_from_slice(&perms_u64.to_le_bytes());
    perms_block[8] = b'T'; // EncryptMetadata = true
    perms_block[9..12].copy_from_slice(b"adb");
    let perms_rand = random_bytes::<4>()?;
    perms_block[12..16].copy_from_slice(&perms_rand);

    let ecb = Aes256::new_from_slice(file_key.as_slice())
        .map_err(|_| "Could not protect this PDF.".to_string())?;
    let mut block = aes::Block::from(perms_block);
    ecb.encrypt_block(&mut block);
    let perms_entry: Vec<u8> = block.to_vec();

    // Encrypt every existing PDF object (before adding /Encrypt and trailer /ID).
    for obj in doc.objects.values_mut() {
        encrypt_object_recursive(obj, &file_key)?;
    }

    let std_cf = dictionary! {
        "AuthEvent" => "DocOpen",
        "CFM" => "AESV3",
        "Length" => 32,
    };
    let encrypt_dict = dictionary! {
        "Filter" => "Standard",
        "V" => 5,
        "R" => 6,
        "Length" => 256,
        "P" => p_value as i64,
        "EncryptMetadata" => true,
        "U" => Object::String(u_entry, StringFormat::Hexadecimal),
        "O" => Object::String(o_entry, StringFormat::Hexadecimal),
        "UE" => Object::String(ue_entry, StringFormat::Hexadecimal),
        "OE" => Object::String(oe_entry, StringFormat::Hexadecimal),
        "Perms" => Object::String(perms_entry, StringFormat::Hexadecimal),
        "CF" => dictionary! {
            "StdCF" => std_cf,
        },
        "StmF" => "StdCF",
        "StrF" => "StdCF",
    };

    let encrypt_id = doc.add_object(Object::Dictionary(encrypt_dict));
    let doc_id = random_bytes::<16>()?.to_vec();
    doc.version = "1.7".to_string();
    doc.trailer.set("Encrypt", Object::Reference(encrypt_id));
    doc.trailer.set(
        "ID",
        vec![
            Object::String(doc_id.clone(), StringFormat::Hexadecimal),
            Object::String(doc_id, StringFormat::Hexadecimal),
        ],
    );

    Ok(())
}

/// Opens an encrypted (or non-standard) PDF with PDFium and writes a clean, unencrypted
/// PDF byte buffer by importing all pages into a fresh PDFium document (preserving vectors,
/// fonts, annotations, and standard Info metadata while stripping the `/Encrypt` handler).
pub fn decrypt_pdf_to_unencrypted_bytes(
    pdf_engine: &PdfEngine,
    source_path: &Path,
    password: Option<String>,
) -> Result<(Vec<u8>, u32), String> {
    let zeroizing_pwd = zeroize_optional_password(password);
    pdf_engine.with_pdfium(|pdfium| {
        let pwd_ref = zeroizing_pwd.as_ref().map(|z| z.as_str());
        let src_doc = pdfium
            .load_pdf_from_file(source_path, pwd_ref)
            .map_err(|e| friendly_pdfium_error(&e))?;

        let page_count = src_doc.pages().len() as u32;
        if page_count == 0 {
            return Err("This PDF has no pages.".to_string());
        }

        let mut dst_doc = pdfium
            .create_new_pdf()
            .map_err(|e| friendly_pdfium_error(&e))?;
        let range = format!("1-{page_count}");
        dst_doc
            .pages_mut()
            .copy_pages_from_document(&src_doc, &range, 0)
            .map_err(|e| friendly_pdfium_error(&e))?;

        // Snapshot source `/Info` metadata before saving so unlock/inspect/re-protect never
        // drops document details or leaks default `PDFium` branding.
        let tag_map: &[(PdfDocumentMetadataTagType, &[u8])] = &[
            (PdfDocumentMetadataTagType::Title, b"Title"),
            (PdfDocumentMetadataTagType::Author, b"Author"),
            (PdfDocumentMetadataTagType::Subject, b"Subject"),
            (PdfDocumentMetadataTagType::Keywords, b"Keywords"),
            (PdfDocumentMetadataTagType::Creator, b"Creator"),
            (PdfDocumentMetadataTagType::Producer, b"Producer"),
            (PdfDocumentMetadataTagType::CreationDate, b"CreationDate"),
            (PdfDocumentMetadataTagType::ModificationDate, b"ModDate"),
        ];
        let mut preserved_tags: Vec<(&[u8], String)> = Vec::new();
        for &(tag_type, key) in tag_map {
            if let Some(tag) = src_doc.metadata().get(tag_type) {
                let val = tag.value().trim().to_string();
                if !val.is_empty() {
                    preserved_tags.push((key, val));
                }
            }
        }

        let mut bytes = dst_doc
            .save_to_bytes()
            .map_err(|e| friendly_pdfium_error(&e))?;

        if let Ok(mut lo_doc) = LoDocument::load_mem(&bytes) {
            let mut info_dict = lopdf::Dictionary::new();
            for (key, val) in preserved_tags {
                let obj = if val.is_ascii() {
                    Object::String(val.into_bytes(), StringFormat::Literal)
                } else {
                    let mut utf16 = Vec::with_capacity(2 + val.len() * 2);
                    utf16.extend_from_slice(&[0xFE, 0xFF]);
                    for unit in val.encode_utf16() {
                        utf16.extend_from_slice(&unit.to_be_bytes());
                    }
                    Object::String(utf16, StringFormat::Hexadecimal)
                };
                info_dict.set(key, obj);
            }
            if info_dict.is_empty() {
                lo_doc.trailer.remove(b"Info");
            } else {
                let info_id = lo_doc.add_object(Object::Dictionary(info_dict));
                lo_doc.trailer.set("Info", Object::Reference(info_id));
            }
            normalize_lopdf_for_save(&mut lo_doc);
            let mut patched = Vec::with_capacity(bytes.len());
            if lo_doc.save_to(&mut patched).is_ok() {
                bytes = patched;
            }
        }

        Ok((bytes, page_count))
    })
}

/// Applies AES-256 password protection to a PDF and saves it atomically (verified by PDFium).
pub fn execute_protect_pdf(
    pdf_engine: &PdfEngine,
    req: &ProtectPdfRequest,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    let source_path = Path::new(&req.source_path);
    if !source_path.is_file() {
        return Err(SafeSaveError::io_error("Source PDF file does not exist."));
    }

    let user_pw = Zeroizing::new(req.user_password.clone());
    if user_pw.is_empty() {
        return Err(SafeSaveError::verify_failed(
            "Enter a password to protect this PDF.",
        ));
    }

    let is_already_encrypted = crate::pdf::editor::is_pdf_file_encrypted(source_path);

    let mut doc = if !is_already_encrypted
        && req.existing_password.as_deref().unwrap_or("").is_empty()
    {
        let raw = fs::read(source_path)
            .map_err(|e| SafeSaveError::io_error(format!("Could not read the PDF file: {e}")))?;
        match LoDocument::load_mem(&raw) {
            Ok(d) => d,
            Err(_) => {
                let (normalized, _) =
                    decrypt_pdf_to_unencrypted_bytes(pdf_engine, source_path, None)
                        .map_err(SafeSaveError::io_error)?;
                LoDocument::load_mem(&normalized)
                    .map_err(|_| SafeSaveError::io_error("Could not read this PDF file."))?
            }
        }
    } else {
        let (decrypted, _) = decrypt_pdf_to_unencrypted_bytes(
            pdf_engine,
            source_path,
            req.existing_password.clone(),
        )
        .map_err(SafeSaveError::verify_failed)?;
        LoDocument::load_mem(&decrypted)
            .map_err(|_| SafeSaveError::io_error("Could not read this PDF file."))?
    };

    let page_count = doc.get_pages().len() as u32;
    crate::pdf::common::replace_pdfium_info_branding(&mut doc);
    encrypt_lopdf_aes256(&mut doc, &user_pw).map_err(SafeSaveError::io_error)?;

    let mut out_bytes = Vec::new();
    doc.save_to(&mut out_bytes)
        .map_err(|e| SafeSaveError::io_error(format!("Failed to write encrypted PDF: {e}")))?;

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

    commit_pdf_bytes_safely_with_password(
        &out_bytes,
        page_count,
        save_mode,
        pdf_engine,
        Some(user_pw.as_str()),
    )
}

/// Removes password encryption losslessly from an encrypted PDF via PDFium.
pub fn execute_unlock_pdf(
    pdf_engine: &PdfEngine,
    req: &UnlockPdfRequest,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    let source_path = Path::new(&req.source_path);
    if !source_path.is_file() {
        return Err(SafeSaveError::io_error("Source PDF file does not exist."));
    }

    let pwd_opt = if req.password.is_empty() {
        None
    } else {
        Some(req.password.clone())
    };
    let (unlocked_bytes, page_count) =
        decrypt_pdf_to_unencrypted_bytes(pdf_engine, source_path, pwd_opt)
            .map_err(SafeSaveError::verify_failed)?;
    let unlocked_bytes = crate::pdf::common::replace_pdfium_branding_in_bytes(&unlocked_bytes)
        .unwrap_or(unlocked_bytes);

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

    commit_pdf_bytes_safely(&unlocked_bytes, page_count, save_mode, pdf_engine)
}

#[cfg(test)]
mod tests {
    use super::*;
    use pdfium_render::prelude::*;

    #[test]
    fn aes256_protect_and_unlock_round_trip_verified_by_pdfium() {
        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");
        let plain_pdf = tmp.path().join("secret_src.pdf");

        engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                let mut page = doc
                    .pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| e.to_string())?;
                let font = doc.fonts_mut().helvetica();
                let mut text = PdfPageTextObject::new(
                    &doc,
                    "Top Secret LocalPDF AES-256",
                    font,
                    PdfPoints::new(16.0),
                )
                .map_err(|e| e.to_string())?;
                text.translate(PdfPoints::new(72.0), PdfPoints::new(720.0))
                    .map_err(|e| e.to_string())?;
                page.objects_mut()
                    .add_text_object(text)
                    .map_err(|e| e.to_string())?;
                doc.save_to_file(&plain_pdf).map_err(|e| e.to_string())?;
                Ok(())
            })
            .expect("create plain pdf");

        let locked_pdf = tmp.path().join("secret_locked.pdf");
        let outcome = execute_protect_pdf(
            &engine,
            &ProtectPdfRequest {
                source_path: plain_pdf.to_string_lossy().into_owned(),
                existing_password: None,
                user_password: "UserPass123!".to_string(),
                replace_original: false,
                destination_path: Some(locked_pdf.to_string_lossy().into_owned()),
            },
        )
        .expect("protect pdf aes-256");
        assert_eq!(outcome.page_count, 1);

        // 1. Opening without password must ask for password
        let no_pw_info = engine.get_document_info(&locked_pdf, None);
        assert!(no_pw_info.is_encrypted);
        assert!(no_pw_info.needs_password);

        // 2. Wrong password must fail with a plain message (no raw engine enum names)
        let wrong_unlock = execute_unlock_pdf(
            &engine,
            &UnlockPdfRequest {
                source_path: locked_pdf.to_string_lossy().into_owned(),
                password: "wrong".to_string(),
                replace_original: false,
                destination_path: Some(tmp.path().join("bad.pdf").to_string_lossy().into_owned()),
            },
        )
        .expect_err("wrong password must fail");
        assert_eq!(wrong_unlock.message, "Incorrect password. Please try again.");

        // 3. Correct password unlocks and preserves exact text
        let ok_user_info = engine.get_document_info(&locked_pdf, Some("UserPass123!".to_string()));
        assert!(!ok_user_info.needs_password);
        assert_eq!(ok_user_info.pages.len(), 1);
        let spans = engine
            .extract_page_text_spans(&locked_pdf, 0, Some("UserPass123!".to_string()))
            .expect("extract text from aes256 pdf");
        assert!(spans.iter().any(|s| s.text.contains("AES-256")));

        // 4. Unlock PDF removes encryption cleanly
        let unlocked_pdf = tmp.path().join("secret_unlocked.pdf");
        let unlock_out = execute_unlock_pdf(
            &engine,
            &UnlockPdfRequest {
                source_path: locked_pdf.to_string_lossy().into_owned(),
                password: "UserPass123!".to_string(),
                replace_original: false,
                destination_path: Some(unlocked_pdf.to_string_lossy().into_owned()),
            },
        )
        .expect("unlock pdf");
        assert_eq!(unlock_out.page_count, 1);

        let after_unlock = engine.get_document_info(&unlocked_pdf, None);
        assert!(!after_unlock.is_encrypted);
        assert!(!after_unlock.needs_password);
        assert_eq!(after_unlock.pages.len(), 1);
    }
}
