//! Milestone 6 — End-to-End Automated Verification Suite
//!
//! Covers cross-module edge cases specified in `SPEC.md` Section 6.3:
//! 1. Password-encrypted PDFs across SQLite FTS5 privacy, Viewer/Thumbnail disk-cache exclusion,
//!    Merge, Split, Compress, and In-Place Edit + crash-recovery suppression.
//! 2. Subset font tag stripping, bundled OFL TrueType fallback (`resources/fonts/`), and Unicode
//!    CID (`> U+00FF`) glyph embedding & searchability round-trip.
//! 3. `< 2 MB` portal target ceiling (`<= 1,980,000` bytes) and unreachable-target graceful reporting.
//! 4. Safe atomic file transactions: collision-free copy naming, corrupt-byte rollback, Windows
//!    exclusive lock detection, and Windows Recycle Bin backup on `ReplaceOriginal`.

use image::{DynamicImage, Rgba, RgbaImage};
use localpdf_app_lib::fs_safe::transaction::{
    commit_pdf_bytes_safely, suggest_non_colliding_copy_path, suggest_non_colliding_dir_path,
    SaveMode,
};
use localpdf_app_lib::index::db::LibraryDb;
use localpdf_app_lib::index::watcher::scan_directory_recursive;
use localpdf_app_lib::pdf::annotations_forms::{
    execute_commit_pdf_edits, load_editor_recovery_draft, save_editor_recovery_draft,
    AddedTextBoxOp, PdfEditCommitRequest,
};
use localpdf_app_lib::pdf::compress::{
    compress_pdf_in_memory, portal_target_ceiling_bytes, CompressionMode,
};
use localpdf_app_lib::pdf::engine::PdfEngine;
use localpdf_app_lib::pdf::merge_split::{
    execute_assemble_and_save, execute_split_pdf, PageRecipeItem, SourcePdfInput, SplitModeSpec,
};
use localpdf_app_lib::pdf::text_edit::{
    inspect_page_editable_text, strip_subset_font_prefix, InPlaceTextEditOp,
};
use lopdf::xref::XrefType;
use lopdf::{dictionary, Document as LoDocument, Object, ObjectId, StringFormat};
use md5::{Digest as _, Md5};
use pdfium_render::prelude::*;
use std::fs;
use std::path::Path;

// ============================================================================
// Pure-Rust PDF 1.4/1.7 Standard Security Handler (128-bit RC4 Revision 3)
// Test Helper so `pdfium.dll` exercises real password encryption end-to-end
// ============================================================================

const PDF_PAD_BYTES: [u8; 32] = [
    0x28, 0xBF, 0x4E, 0x5E, 0x4E, 0x75, 0x8A, 0x41, 0x64, 0x00, 0x4E, 0x56, 0xFF, 0xFA, 0x01, 0x08,
    0x2E, 0x2E, 0x00, 0xB6, 0xD0, 0x68, 0x3E, 0x80, 0x2F, 0x0C, 0xA9, 0xFE, 0x64, 0x53, 0x69, 0x7A,
];

fn rc4_apply(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut s = [0u8; 256];
    for (i, slot) in s.iter_mut().enumerate() {
        *slot = i as u8;
    }
    let mut j: usize = 0;
    for i in 0..256 {
        j = (j + (s[i] as usize) + (key[i % key.len()] as usize)) & 0xFF;
        s.swap(i, j);
    }
    let mut i: usize = 0;
    j = 0;
    let mut out = Vec::with_capacity(data.len());
    for &byte in data {
        i = (i + 1) & 0xFF;
        j = (j + (s[i] as usize)) & 0xFF;
        s.swap(i, j);
        let k = s[((s[i] as usize) + (s[j] as usize)) & 0xFF];
        out.push(byte ^ k);
    }
    out
}

fn pad_pdf_password(pwd: &[u8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    let n = pwd.len().min(32);
    out[..n].copy_from_slice(&pwd[..n]);
    out[n..].copy_from_slice(&PDF_PAD_BYTES[..(32 - n)]);
    out
}

fn encrypt_object_recursive(file_key: &[u8], obj_id: ObjectId, obj: &mut Object) {
    let mut key_input = Vec::with_capacity(file_key.len() + 5);
    key_input.extend_from_slice(file_key);
    key_input.extend_from_slice(&obj_id.0.to_le_bytes()[..3]);
    key_input.extend_from_slice(&obj_id.1.to_le_bytes()[..2]);
    let obj_key_len = (file_key.len() + 5).min(16);
    let digest = Md5::digest(&key_input);
    let obj_rc4_key = &digest[..obj_key_len];

    fn walk(rc4_key: &[u8], item: &mut Object) {
        match item {
            Object::String(ref mut bytes, _) => {
                *bytes = rc4_apply(rc4_key, bytes);
            }
            Object::Stream(ref mut stream) => {
                for (_, val) in stream.dict.iter_mut() {
                    walk(rc4_key, val);
                }
                stream.content = rc4_apply(rc4_key, &stream.content);
                stream.dict.set("Length", stream.content.len() as i64);
            }
            Object::Array(ref mut arr) => {
                for el in arr.iter_mut() {
                    walk(rc4_key, el);
                }
            }
            Object::Dictionary(ref mut dict) => {
                for (_, val) in dict.iter_mut() {
                    walk(rc4_key, val);
                }
            }
            _ => {}
        }
    }

    walk(obj_rc4_key, obj);
}

/// Encrypts an existing unencrypted PDF byte buffer with 128-bit RC4 Revision 3
/// (`/Filter /Standard /V 2 /R 3 /Length 128`) requiring `user_password` to open.
fn encrypt_pdf_rc4_128(plain_pdf_bytes: &[u8], user_password: &str, owner_password: &str) -> Vec<u8> {
    let mut doc = LoDocument::load_mem(plain_pdf_bytes).expect("load plain pdf into lopdf");

    let file_id_bytes = b"LocalPDFMilestone6TestFileID0001".to_vec();
    let permissions: i32 = -4; // Standard permit bits with reserved high bits set
    let key_len: usize = 16; // 128 bits

    // PDF 1.7 Algorithm 3.3: Compute /O (32 bytes)
    let owner_padded = pad_pdf_password(owner_password.as_bytes());
    let mut owner_hash = Md5::digest(owner_padded).to_vec();
    for _ in 0..50 {
        owner_hash = Md5::digest(&owner_hash).to_vec();
    }
    let owner_rc4_key = &owner_hash[..key_len];
    let mut o_val = rc4_apply(owner_rc4_key, &pad_pdf_password(user_password.as_bytes()));
    for step in 1u8..=19 {
        let xor_key: Vec<u8> = owner_rc4_key.iter().map(|b| b ^ step).collect();
        o_val = rc4_apply(&xor_key, &o_val);
    }

    // PDF 1.7 Algorithm 3.2: Compute 16-byte file encryption key
    let mut m = Vec::new();
    m.extend_from_slice(&pad_pdf_password(user_password.as_bytes()));
    m.extend_from_slice(&o_val);
    m.extend_from_slice(&(permissions as u32).to_le_bytes());
    m.extend_from_slice(&file_id_bytes);
    let mut file_key = Md5::digest(&m)[..key_len].to_vec();
    for _ in 0..50 {
        file_key = Md5::digest(&file_key)[..key_len].to_vec();
    }

    // PDF 1.7 Algorithm 3.5: Compute /U (32 bytes)
    let mut u_md5 = Md5::new();
    u_md5.update(PDF_PAD_BYTES);
    u_md5.update(&file_id_bytes);
    let mut u_hash = rc4_apply(&file_key, &u_md5.finalize());
    for step in 1u8..=19 {
        let xor_key: Vec<u8> = file_key.iter().map(|b| b ^ step).collect();
        u_hash = rc4_apply(&xor_key, &u_hash);
    }
    let mut u_val = u_hash;
    u_val.extend_from_slice(&PDF_PAD_BYTES[..16]);

    // Encrypt every object in `doc` before inserting `/Encrypt`
    let existing_ids: Vec<ObjectId> = doc.objects.keys().copied().collect();
    for oid in existing_ids {
        if let Some(obj) = doc.objects.get_mut(&oid) {
            encrypt_object_recursive(&file_key, oid, obj);
        }
    }

    let encrypt_id = doc.add_object(dictionary! {
        "Filter" => "Standard",
        "V" => 2,
        "R" => 3,
        "Length" => 128,
        "P" => permissions,
        "O" => Object::String(o_val, StringFormat::Hexadecimal),
        "U" => Object::String(u_val, StringFormat::Hexadecimal),
    });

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

    doc.trailer.set("Encrypt", encrypt_id);
    doc.trailer.set(
        "ID",
        vec![
            Object::String(file_id_bytes.clone(), StringFormat::Hexadecimal),
            Object::String(file_id_bytes, StringFormat::Hexadecimal),
        ],
    );

    let mut out = Vec::new();
    doc.save_to(&mut out).expect("serialize encrypted pdf");
    out
}

// ============================================================================
// Test 1: Password-Encrypted PDF End-to-End Workflow & Privacy Invariants
// ============================================================================

#[test]
fn encrypted_pdf_end_to_end_privacy_viewer_merge_split_compress_and_edit() {
    let engine = PdfEngine::discover(None, None);
    let tmp = tempfile::tempdir().expect("tempdir");
    let linked_dir = tmp.path().join("vault_docs");
    let thumbs_dir = tmp.path().join("thumbs");
    let rec_dir = tmp.path().join("recovery");
    fs::create_dir_all(&linked_dir).expect("vault_docs");
    fs::create_dir_all(&thumbs_dir).expect("thumbs");

    // 1. Build a 2-page PDF containing confidential text + a high-DPI raster image, then encrypt it!
    let plain_bytes = engine
        .with_pdfium(|pdfium| {
            let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;

            // Page 1: Secret text + dense raster banner
            let mut p1 = doc
                .pages_mut()
                .create_page_at_end(PdfPagePaperSize::a4())
                .map_err(|e| e.to_string())?;
            let font1 = doc.fonts_mut().helvetica();
            let mut t1 = PdfPageTextObject::new(
                &doc,
                "CONFIDENTIAL-SALARY-88921",
                font1,
                PdfPoints::new(14.0),
            )
            .map_err(|e| e.to_string())?;
            t1.translate(PdfPoints::new(72.0), PdfPoints::new(740.0))
                .map_err(|e| e.to_string())?;
            p1.objects_mut()
                .add_text_object(t1)
                .map_err(|e| e.to_string())?;

            let mut banner = RgbaImage::new(900, 400);
            for (x, y, px) in banner.enumerate_pixels_mut() {
                *px = Rgba([
                    ((x * 13 + y * 7) % 256) as u8,
                    ((x * 5 + y * 19) % 256) as u8,
                    ((x * 23 + y * 3) % 256) as u8,
                    255,
                ]);
            }
            p1.objects_mut()
                .create_image_object(
                    PdfPoints::new(72.0),
                    PdfPoints::new(360.0),
                    &DynamicImage::ImageRgba8(banner),
                    Some(PdfPoints::new(240.0)),
                    Some(PdfPoints::new(110.0)),
                )
                .map_err(|e| e.to_string())?;

            // Page 2: Second secret phrase
            let mut p2 = doc
                .pages_mut()
                .create_page_at_end(PdfPagePaperSize::a4())
                .map_err(|e| e.to_string())?;
            let font2 = doc.fonts_mut().helvetica();
            let mut t2 = PdfPageTextObject::new(
                &doc,
                "QUARTERLY-BONUS-4410",
                font2,
                PdfPoints::new(14.0),
            )
            .map_err(|e| e.to_string())?;
            t2.translate(PdfPoints::new(72.0), PdfPoints::new(740.0))
                .map_err(|e| e.to_string())?;
            p2.objects_mut()
                .add_text_object(t2)
                .map_err(|e| e.to_string())?;

            doc.save_to_bytes().map_err(|e| e.to_string())
        })
        .expect("create plain 2-page pdf");

    let enc_bytes = encrypt_pdf_rc4_128(&plain_bytes, "Vault#2026!", "Owner#9999!");
    let enc_path = linked_dir.join("executive_payroll.pdf");
    fs::write(&enc_path, &enc_bytes).expect("write encrypted pdf");

    // Also create a plain 1-page cover sheet for Merge testing
    let cover_path = tmp.path().join("cover_sheet.pdf");
    engine
        .with_pdfium(|pdfium| {
            let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
            let mut p = doc
                .pages_mut()
                .create_page_at_end(PdfPagePaperSize::a4())
                .map_err(|e| e.to_string())?;
            let font = doc.fonts_mut().helvetica();
            let mut txt = PdfPageTextObject::new(&doc, "PUBLIC-COVER-SHEET", font, PdfPoints::new(16.0))
                .map_err(|e| e.to_string())?;
            txt.translate(PdfPoints::new(72.0), PdfPoints::new(740.0))
                .map_err(|e| e.to_string())?;
            p.objects_mut().add_text_object(txt).map_err(|e| e.to_string())?;
            doc.save_to_file(&cover_path).map_err(|e| e.to_string())
        })
        .expect("write cover pdf");

    // 2. SQLite FTS5 Privacy Verification (SPEC.md 4.1):
    //    Encrypted PDF MUST be indexed by filename (`is_encrypted == true`), and its body text MUST NOT exist in FTS5.
    let db = LibraryDb::open(&tmp.path().join("index.db")).expect("open index.db");
    let indexed_count = scan_directory_recursive(&linked_dir, &db, &engine);
    assert_eq!(indexed_count, 1);

    let name_hits = db.search("executive_payroll", 10).expect("search filename");
    assert_eq!(name_hits.len(), 1);
    assert!(name_hits[0].file.is_encrypted);

    let secret_hits = db
        .search("CONFIDENTIAL", 10)
        .expect("search encrypted body");
    assert!(
        secret_hits.is_empty(),
        "encrypted PDF body text must never be stored in SQLite FTS5"
    );

    // 3. Viewer & Thumbnail Disk-Cache Privacy Verification (SPEC.md 4.6 & 5.2):
    let locked_info = engine.get_document_info(&enc_path, None);
    assert!(locked_info.is_encrypted);
    assert!(locked_info.needs_password);

    let wrong_pwd_info = engine.get_document_info(&enc_path, Some("WrongPassword!".to_string()));
    assert!(wrong_pwd_info.needs_password);
    assert!(wrong_pwd_info.error_message.is_some());

    let unlocked_info = engine.get_document_info(&enc_path, Some("Vault#2026!".to_string()));
    assert!(unlocked_info.is_encrypted);
    assert!(!unlocked_info.needs_password);
    assert_eq!(unlocked_info.pages.len(), 2);

    let rendered_thumb = engine
        .render_page_png(
            &enc_path,
            0,
            200,
            Some("Vault#2026!".to_string()),
            Some(&thumbs_dir),
        )
        .expect("render unlocked encrypted thumbnail in memory");
    assert!(rendered_thumb.starts_with(b"\x89PNG"));
    assert_eq!(
        fs::read_dir(&thumbs_dir).unwrap().count(),
        0,
        "encrypted PDF thumbnails must never be cached to disk"
    );

    // 4. Merge Unlocked Encrypted PDF + Plain Cover PDF
    let merged_out = tmp.path().join("merged_unlocked.pdf");
    let merge_outcome = execute_assemble_and_save(
        &engine,
        &[
            SourcePdfInput {
                source_id: "cover".to_string(),
                path: cover_path.to_string_lossy().into_owned(),
                password: None,
            },
            SourcePdfInput {
                source_id: "enc".to_string(),
                path: enc_path.to_string_lossy().into_owned(),
                password: Some("Vault#2026!".to_string()),
            },
        ],
        &[
            PageRecipeItem::Source {
                source_id: "cover".to_string(),
                page_index: 0,
                extra_rotation_degrees: 0,
            },
            PageRecipeItem::Source {
                source_id: "enc".to_string(),
                page_index: 0,
                extra_rotation_degrees: 0,
            },
            PageRecipeItem::Source {
                source_id: "enc".to_string(),
                page_index: 1,
                extra_rotation_degrees: 0,
            },
        ],
        SaveMode::SaveAsCopy {
            destination_path: merged_out.clone(),
        },
    )
    .expect("merge unlocked encrypted pdf");
    assert_eq!(merge_outcome.page_count, 3);
    assert_eq!(
        engine
            .search_in_document(&merged_out, "QUARTERLY-BONUS-4410", None)
            .unwrap()
            .len(),
        1
    );

    // 5. Split Unlocked Encrypted PDF
    let split_out = tmp.path().join("split_page2.pdf");
    let split_res = execute_split_pdf(
        &engine,
        &SourcePdfInput {
            source_id: "enc".to_string(),
            path: enc_path.to_string_lossy().into_owned(),
            password: Some("Vault#2026!".to_string()),
        },
        &SplitModeSpec::CustomRanges {
            range_expr: "2".to_string(),
            merge_into_single_pdf: true,
        },
        Some(&split_out),
        None,
        false,
    )
    .expect("split unlocked encrypted pdf");
    assert_eq!(split_res.files.len(), 1);
    assert_eq!(split_res.files[0].page_count, 1);

    // 6. Compress Unlocked Encrypted PDF
    let (compressed_bytes, cmp_analysis) = compress_pdf_in_memory(
        &engine,
        &enc_path,
        Some("Vault#2026!".to_string()),
        CompressionMode::Balanced,
    )
    .expect("compress unlocked encrypted pdf");
    assert!(cmp_analysis.is_encrypted);
    assert_eq!(cmp_analysis.page_count, 2);
    assert!(compressed_bytes.starts_with(b"%PDF-"));

    // 7. In-Place Edit Unlocked Encrypted PDF + Verify Crash-Recovery Disk Suppression
    save_editor_recovery_draft(&rec_dir, &enc_path, true, r#"{"inPlaceEdits":{"0:0":{}}}"#)
        .expect("encrypted recovery draft call");
    assert!(
        load_editor_recovery_draft(&rec_dir, &enc_path).is_none(),
        "crash-recovery drafts must be suppressed for encrypted PDFs"
    );

    let p1_spans = inspect_page_editable_text(&engine, &enc_path, 0, Some("Vault#2026!".to_string()))
        .expect("inspect encrypted spans");
    assert_eq!(p1_spans.spans.len(), 1);

    let edited_enc_out = tmp.path().join("payroll_sanitized.pdf");
    execute_commit_pdf_edits(
        &engine,
        &PdfEditCommitRequest {
            source_path: enc_path.to_string_lossy().into_owned(),
            password: Some("Vault#2026!".to_string()),
            in_place_text_edits: vec![InPlaceTextEditOp {
                page_index: 0,
                object_index: p1_spans.spans[0].object_index,
                original_text: p1_spans.spans[0].text.clone(),
                new_text: "SALARY-BAND-PUBLIC-L4".to_string(),
                color_hex: Some("#0F172A".to_string()),
                font_size_pts: None,
            }],
            added_texts: vec![],
            added_images: vec![],
            annotations: vec![],
            form_updates: vec![],
            flatten_forms: false,
        },
        SaveMode::SaveAsCopy {
            destination_path: edited_enc_out.clone(),
        },
    )
    .expect("commit in-place edit on encrypted pdf");

    assert!(
        engine
            .search_in_document(&edited_enc_out, "CONFIDENTIAL-SALARY-88921", None)
            .unwrap()
            .is_empty(),
        "replaced confidential span must be removed from output content stream"
    );
    assert_eq!(
        engine
            .search_in_document(&edited_enc_out, "SALARY-BAND-PUBLIC-L4", None)
            .unwrap()
            .len(),
        1
    );
}

// ============================================================================
// Test 2: Subset Font Tag Stripping & Unicode CID (`> U+00FF`) TrueType Fallback
// ============================================================================

#[test]
fn subset_font_stripping_bundled_ofl_fallback_and_unicode_cid_roundtrip() {
    assert_eq!(
        strip_subset_font_prefix("BCDFEE+Calibri-Bold"),
        "Calibri-Bold"
    );
    assert_eq!(
        strip_subset_font_prefix("ZZZZZZ+TimesNewRomanPS-ItalicMT"),
        "TimesNewRomanPS-ItalicMT"
    );
    assert_eq!(strip_subset_font_prefix("ArialMT"), "ArialMT");
    assert_eq!(
        strip_subset_font_prefix("abc123+NotASubsetPrefix"),
        "abc123+NotASubsetPrefix"
    );

    // Verify bundled offline OFL fonts exist inside `src-tauri/resources/fonts/`
    let engine = PdfEngine::discover(None, None);
    let fonts_dir = engine
        .bundled_fonts_dir()
        .expect("bundled resources/fonts directory must exist");
    for required_font in [
        "Carlito-Regular.ttf",
        "Carlito-Bold.ttf",
        "Arimo.ttf",
        "Tinos-Regular.ttf",
        "Cousine-Regular.ttf",
    ] {
        assert!(
            fonts_dir.join(required_font).is_file(),
            "missing required bundled OFL font: {required_font}"
        );
    }

    // Create a base-14 PDF (ASCII Helvetica) and replace text in-place with Unicode CID glyphs (`€`, `—`, `Ω`)
    let tmp = tempfile::tempdir().expect("tempdir");
    let src_pdf = tmp.path().join("ascii_invoice.pdf");
    engine
        .with_pdfium(|pdfium| {
            let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
            let mut page = doc
                .pages_mut()
                .create_page_at_end(PdfPagePaperSize::a4())
                .map_err(|e| e.to_string())?;
            let font = doc.fonts_mut().helvetica();
            let mut txt = PdfPageTextObject::new(&doc, "Amount: USD 100", font, PdfPoints::new(13.0))
                .map_err(|e| e.to_string())?;
            txt.translate(PdfPoints::new(72.0), PdfPoints::new(720.0))
                .map_err(|e| e.to_string())?;
            page.objects_mut().add_text_object(txt).map_err(|e| e.to_string())?;
            doc.save_to_file(&src_pdf).map_err(|e| e.to_string())
        })
        .expect("create ascii pdf");

    let report = inspect_page_editable_text(&engine, &src_pdf, 0, None).expect("inspect ascii");
    let unicode_out = tmp.path().join("unicode_invoice.pdf");

    execute_commit_pdf_edits(
        &engine,
        &PdfEditCommitRequest {
            source_path: src_pdf.to_string_lossy().into_owned(),
            password: None,
            in_place_text_edits: vec![InPlaceTextEditOp {
                page_index: 0,
                object_index: report.spans[0].object_index,
                original_text: report.spans[0].text.clone(),
                // Contains Euro sign U+20AC (`> 0xFF`), triggering `cid_unicode = true` TrueType embedding
                new_text: "Montant: €1,450 — Café".to_string(),
                color_hex: Some("#1E293B".to_string()),
                font_size_pts: Some(14.0),
            }],
            added_texts: vec![AddedTextBoxOp {
                page_index: 0,
                left: 0.12,
                top: 0.30,
                width: 0.5,
                height: 0.08,
                text: "Référence: Ł-2026 — Payé".to_string(),
                font_family: "calibri".to_string(),
                font_size_pts: 12.0,
                color_hex: "#0F172A".to_string(),
                bold: true,
                italic: false,
                cover_background_hex: None,
            }],
            added_images: vec![],
            annotations: vec![],
            form_updates: vec![],
            flatten_forms: false,
        },
        SaveMode::SaveAsCopy {
            destination_path: unicode_out.clone(),
        },
    )
    .expect("commit unicode CID text edits");

    assert_eq!(
        engine
            .search_in_document(&unicode_out, "€1,450", None)
            .unwrap()
            .len(),
        1,
        "embedded Unicode Euro glyph must round-trip as searchable text"
    );
    assert_eq!(
        engine
            .search_in_document(&unicode_out, "Ł-2026", None)
            .unwrap()
            .len(),
        1,
        "embedded Unicode Latin Extended-A CID glyph (> U+00FF) must round-trip as searchable text"
    );
}

// ============================================================================
// Test 3: `< 2 MB` Portal Ceiling Formula & Unreachable Target Graceful Handling
// ============================================================================

#[test]
fn portal_2mb_target_ceiling_and_unreachable_target_graceful_fallback() {
    // 2.0 MB portal ceiling MUST be strictly `<= 1,980,000` bytes so it passes BOTH
    // strict decimal (`2,000,000` B) and binary (`2,097,152` B) upload validators.
    let two_mb_ceiling = portal_target_ceiling_bytes(2.0);
    assert_eq!(two_mb_ceiling, 1_980_000);
    assert!(two_mb_ceiling < 2_000_000);
    assert!(two_mb_ceiling < 2 * 1024 * 1024);

    // Build an image-dense multi-page PDF whose minimum 72 DPI / Q36 JPEG representation exceeds 99 KB (`0.1 MB`)
    let engine = PdfEngine::discover(None, None);
    let tmp = tempfile::tempdir().expect("tempdir");
    let dense_pdf = tmp.path().join("dense_4page_scan.pdf");

    engine
        .with_pdfium(|pdfium| {
            let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
            let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
            for p_idx in 0..4u64 {
                let mut page = doc
                    .pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| e.to_string())?;
                let pw = page.width();
                let ph = page.height();

                let mut noisy = RgbaImage::new(900, 1200);
                state ^= p_idx.wrapping_mul(0xBF58_476D_1CE4_E5B9);
                for px in noisy.pixels_mut() {
                    // Pseudo-random xorshift64* high-frequency pixel noise
                    state ^= state >> 12;
                    state ^= state << 25;
                    state ^= state >> 27;
                    let v = state.wrapping_mul(0x2545_F491_4F6C_DD1D);
                    *px = Rgba([v as u8, (v >> 8) as u8, (v >> 16) as u8, 255]);
                }

                page.objects_mut()
                    .create_image_object(
                        PdfPoints::new(0.0),
                        PdfPoints::new(0.0),
                        &DynamicImage::ImageRgba8(noisy),
                        Some(pw),
                        Some(ph),
                    )
                    .map_err(|e| e.to_string())?;
            }
            doc.save_to_file(&dense_pdf).map_err(|e| e.to_string())
        })
        .expect("create dense 4-page scan");

    // Request an unreachable tiny target (`0.1 MB` = 99,000 bytes)
    let (best_bytes, analysis) = compress_pdf_in_memory(
        &engine,
        &dense_pdf,
        None,
        CompressionMode::TargetMaxMb { max_mb: 0.1 },
    )
    .expect("unreachable target must still succeed cleanly with smallest legible candidate");

    assert_eq!(analysis.target_ceiling_bytes, Some(99_000));
    assert!(
        !analysis.reached_target,
        "4 high-entropy full-page color scans must report reached_target == false for 99 KB"
    );
    assert!(
        (best_bytes.len() as u64) < analysis.original_bytes,
        "smallest legible candidate must still reduce original size significantly"
    );

    // And the returned best candidate must pass full atomic PDFium save verification
    let out_copy = tmp.path().join("dense_best_effort.pdf");
    let saved = commit_pdf_bytes_safely(
        &best_bytes,
        4,
        SaveMode::SaveAsCopy {
            destination_path: out_copy,
        },
        &engine,
    )
    .expect("save best-effort compressed pdf");
    assert_eq!(saved.page_count, 4);
}

// ============================================================================
// Test 4: Safe Atomic Transactions, Temp Cleanup & Windows Recycle Bin Swap
// ============================================================================

#[test]
fn safe_transaction_staging_cleanup_collision_naming_and_recycle_bin_replace() {
    let engine = PdfEngine::discover(None, None);
    let tmp = tempfile::tempdir().expect("tempdir");

    // 1. Multi-step collision-free file & split-folder naming
    let base = tmp.path().join("tax_return.pdf");
    fs::write(&base, b"placeholder").unwrap();

    let c1 = suggest_non_colliding_copy_path(&base, "_edited");
    assert!(c1.ends_with("tax_return_edited.pdf"));
    fs::write(&c1, b"1").unwrap();

    let c2 = suggest_non_colliding_copy_path(&base, "_edited");
    assert!(c2.ends_with("tax_return_edited (2).pdf"));
    fs::write(&c2, b"2").unwrap();

    let c3 = suggest_non_colliding_copy_path(&base, "_edited");
    assert!(c3.ends_with("tax_return_edited (3).pdf"));

    let d1 = suggest_non_colliding_dir_path(tmp.path(), "tax_return_split");
    fs::create_dir_all(&d1).unwrap();
    let d2 = suggest_non_colliding_dir_path(tmp.path(), "tax_return_split");
    assert!(d2.ends_with("tax_return_split (2)"));

    // 2. Atomic ReplaceOriginal moving previous original to Windows Recycle Bin
    let work_dir = tmp.path().join("atomic_swap");
    fs::create_dir_all(&work_dir).unwrap();
    let target_pdf = work_dir.join("localpdf_m6_recycle_swap_test.pdf");

    let make_n_page_pdf = |n: usize, tag: &str| -> Vec<u8> {
        engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                for idx in 0..n {
                    let mut p = doc
                        .pages_mut()
                        .create_page_at_end(PdfPagePaperSize::a4())
                        .map_err(|e| e.to_string())?;
                    let font = doc.fonts_mut().helvetica();
                    let mut t = PdfPageTextObject::new(
                        &doc,
                        format!("{tag}-PAGE-{}", idx + 1),
                        font,
                        PdfPoints::new(14.0),
                    )
                    .map_err(|e| e.to_string())?;
                    t.translate(PdfPoints::new(72.0), PdfPoints::new(720.0))
                        .map_err(|e| e.to_string())?;
                    p.objects_mut().add_text_object(t).map_err(|e| e.to_string())?;
                }
                doc.save_to_bytes().map_err(|e| e.to_string())
            })
            .expect("generate test pdf")
    };

    let v1_bytes = make_n_page_pdf(1, "ORIGINAL-V1");
    fs::write(&target_pdf, &v1_bytes).expect("write v1 original");

    // Wrong expected page count must trigger VERIFY_FAILED, leave V1 untouched, and leave ZERO `.tmp` files behind
    let v2_bytes = make_n_page_pdf(2, "UPDATED-V2");
    let mismatch_err = commit_pdf_bytes_safely(
        &v2_bytes,
        99, // Intentional page-count mismatch
        SaveMode::ReplaceOriginal {
            original_path: target_pdf.clone(),
        },
        &engine,
    )
    .unwrap_err();
    assert_eq!(mismatch_err.code, "VERIFY_FAILED");
    assert_eq!(fs::read(&target_pdf).unwrap(), v1_bytes);
    assert_eq!(
        count_tmp_files(&work_dir),
        0,
        "failed verification must clean up all staging .tmp files"
    );

    // Valid ReplaceOriginal moves V1 safely to Windows Recycle Bin and atomically places V2
    let swap_outcome = commit_pdf_bytes_safely(
        &v2_bytes,
        2,
        SaveMode::ReplaceOriginal {
            original_path: target_pdf.clone(),
        },
        &engine,
    )
    .expect("atomic ReplaceOriginal via Windows Recycle Bin");

    assert!(swap_outcome.replaced_original_to_recycle_bin);
    assert_eq!(swap_outcome.page_count, 2);
    assert_eq!(count_tmp_files(&work_dir), 0);
    assert_eq!(
        engine
            .search_in_document(&target_pdf, "UPDATED-V2-PAGE-2", None)
            .unwrap()
            .len(),
        1
    );
}

fn count_tmp_files(dir: &Path) -> usize {
    fs::read_dir(dir)
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .to_ascii_lowercase()
                .ends_with(".tmp")
        })
        .count()
}
