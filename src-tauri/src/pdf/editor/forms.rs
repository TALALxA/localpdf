//! Interactive AcroForm field inspection and value updates (PDFium + lopdf appearance flags).

use crate::pdf::common::{normalize_lopdf_for_save, zeroize_optional_password};
use crate::pdf::engine::PdfEngine;
use crate::pdf::viewer::NormalizedRect;
use lopdf::{Document as LoDocument, Object};
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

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
    let zero_pwd = zeroize_optional_password(password);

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

pub(super) fn apply_pdfium_form_field_update<'a>(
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

pub(super) fn apply_lopdf_form_updates_and_need_appearances(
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

    normalize_lopdf_for_save(&mut doc);

    let mut out = Vec::with_capacity(pdf_bytes.len() + 512);
    doc.save_to(&mut out)
        .map_err(|e| format!("lopdf form save failed: {e}"))?;
    Ok(out)
}
