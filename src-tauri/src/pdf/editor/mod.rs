//! PDF Editor domain modules: signatures, forms, crash-recovery drafts, base64, and commit pipeline.

pub mod base64;
pub mod commit;
pub mod forms;
pub mod recovery;
pub mod signatures;

pub use base64::{decode_base64, encode_base64};
pub use commit::{
    execute_commit_pdf_edits, AddedImageOp, AddedTextBoxOp, EditorAnnotationOp,
    PdfEditCommitRequest,
};
pub use forms::{inspect_pdf_form_fields, FormFieldUpdateOp, PdfFormFieldInfo};
pub use recovery::{
    clear_editor_recovery_draft, load_editor_recovery_draft, prune_stale_recovery_drafts,
    save_editor_recovery_draft, RecoveryDraftEnvelope,
};
pub use signatures::{
    clean_signature_image_bytes, clean_uploaded_signature_image_file, delete_saved_signature,
    list_saved_signatures, rename_saved_signature, save_signature_png, SavedSignatureItem,
    SavedSignatureMeta,
};

use lopdf::Document as LoDocument;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

/// Writes `data` to `target` atomically via a unique sibling `.tmp` file + `sync_all()`.
pub(crate) fn atomic_write_file(target: &Path, data: &[u8]) -> Result<(), String> {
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

pub(crate) fn unix_now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs_safe::transaction::SaveMode;
    use crate::pdf::engine::PdfEngine;
    use crate::pdf::viewer::NormalizedRect;
    use image::codecs::png::PngEncoder;
    use image::{ColorType, DynamicImage, ImageEncoder, Rgba, RgbaImage};
    use lopdf::Object;
    use pdfium_render::prelude::*;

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
        let renamed =
            rename_saved_signature(&sig_dir, &saved_sig.id, "Work Signature").expect("rename sig");
        assert_eq!(renamed, "Work Signature");
        let listed_sigs = list_saved_signatures(&sig_dir).expect("list sigs");
        assert_eq!(listed_sigs[0].label, "Work Signature");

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
                    align: None,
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
                    align: None,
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
                    align: None,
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
                align: None,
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
                align: None,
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
                align: None,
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
