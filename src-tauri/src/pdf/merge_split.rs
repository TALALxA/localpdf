use crate::fs_safe::transaction::{
    commit_pdf_bytes_safely, suggest_non_colliding_copy_path, suggest_non_colliding_dir_path,
    SafeSaveError, SafeSaveOutcome, SaveMode,
};
use crate::index::db::normalize_path_str;
use crate::pdf::common::{
    friendly_pdfium_error, normalize_lopdf_for_save, zeroize_optional_password,
};
use crate::pdf::engine::PdfEngine;
use crate::pdf::viewer::PdfBookmarkNode;
use lopdf::{dictionary, Document as LoDocument, Object, ObjectId, StringFormat};
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourcePdfInput {
    pub source_id: String,
    pub path: String,
    pub password: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PageRecipeItem {
    #[serde(rename_all = "camelCase")]
    Source {
        source_id: String,
        /// 0-based page index in the referenced `SourcePdfInput`
        page_index: u32,
        /// Additional clockwise rotation in degrees (`0`, `90`, `180`, `270`, `-90`, etc.)
        #[serde(default)]
        extra_rotation_degrees: i32,
    },
    #[serde(rename_all = "camelCase")]
    Blank {
        width_pts: f32,
        height_pts: f32,
        #[serde(default)]
        extra_rotation_degrees: i32,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum SplitModeSpec {
    #[serde(rename_all = "camelCase")]
    CustomRanges {
        range_expr: String,
        merge_into_single_pdf: bool,
    },
    #[serde(rename_all = "camelCase")]
    FixedInterval { every_n_pages: u32 },
    #[serde(rename_all = "camelCase")]
    BurstPages {
        /// Optional 1-based page numbers to burst; if empty, bursts all pages `1..=N`.
        #[serde(default)]
        selected_pages: Vec<u32>,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitExecutionResult {
    pub output_dir: String,
    pub files: Vec<SafeSaveOutcome>,
}

/// Parses a human-friendly 1-based page range expression (e.g. `"1-3, 5, 8-10"`)
/// against `total_pages`, validating syntax and bounds strictly.
pub fn parse_page_ranges(expr: &str, total_pages: u32) -> Result<Vec<(u32, u32)>, String> {
    if total_pages == 0 {
        return Err("Source PDF has 0 pages.".to_string());
    }
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return Err("Enter at least one page or range (for example: 1-3, 5).".to_string());
    }

    let mut ranges = Vec::new();
    for raw_part in trimmed.split(',') {
        let part = raw_part.trim();
        if part.is_empty() {
            return Err("Range list contains an empty entry near a comma.".to_string());
        }

        if let Some((lhs, rhs)) = part.split_once('-') {
            let start: u32 = lhs
                .trim()
                .parse()
                .map_err(|_| format!("Invalid page number in range '{part}'."))?;
            let end: u32 = rhs
                .trim()
                .parse()
                .map_err(|_| format!("Invalid page number in range '{part}'."))?;

            if start == 0 || end == 0 {
                return Err(format!("Page numbers start at 1 (invalid range '{part}')."));
            }
            if start > end {
                return Err(format!(
                    "Invalid range '{part}': start page ({start}) must be <= end page ({end})."
                ));
            }
            if end > total_pages {
                return Err(format!(
                    "Range '{part}' exceeds the document's {total_pages} page(s)."
                ));
            }
            ranges.push((start, end));
        } else {
            let page: u32 = part
                .parse()
                .map_err(|_| format!("Invalid page number '{part}'."))?;
            if page == 0 {
                return Err("Page numbers start at 1.".to_string());
            }
            if page > total_pages {
                return Err(format!(
                    "Page {page} exceeds the document's {total_pages} page(s)."
                ));
            }
            ranges.push((page, page));
        }
    }

    Ok(ranges)
}

struct PreparedSource {
    normalized_bytes: Vec<u8>,
    page_count: u32,
    bookmarks: Vec<PdfBookmarkNode>,
}

/// Builds an assembled PDF byte buffer from `sources` and `items` (handling encrypted inputs,
/// mixed page dimensions, page rotations, AcroForm field collision namespacing, and bookmark
/// destination remapping). Returns `(pdf_bytes, output_page_count)`.
pub fn build_assembled_pdf_bytes(
    pdf_engine: &PdfEngine,
    sources: &[SourcePdfInput],
    items: &[PageRecipeItem],
) -> Result<(Vec<u8>, u32), SafeSaveError> {
    if items.is_empty() {
        return Err(SafeSaveError::verify_failed(
            "Output PDF must contain at least 1 page.",
        ));
    }

    let prepared_map = prepare_sources_for_assembly(pdf_engine, sources)?;
    let source_order: Vec<String> = sources.iter().map(|s| s.source_id.clone()).collect();
    build_assembled_pdf_bytes_from_prepared(pdf_engine, &prepared_map, &source_order, items)
}

fn prepare_sources_for_assembly(
    pdf_engine: &PdfEngine,
    sources: &[SourcePdfInput],
) -> Result<HashMap<String, PreparedSource>, SafeSaveError> {
    // 1. Load & decrypt each referenced source PDF into clean normalized in-memory bytes,
    //    and capture its source bookmark hierarchy via our viewer extractor.
    let mut prepared_list: Vec<(String, PreparedSource)> = Vec::with_capacity(sources.len());
    for src in sources {
        let src_path = Path::new(&src.path);
        if !src_path.is_file() {
            return Err(SafeSaveError::io_error(format!(
                "Source PDF does not exist: {}",
                src.path
            )));
        }

        let info = pdf_engine.get_document_info(src_path, src.password.clone());
        if info.needs_password {
            return Err(SafeSaveError::io_error(format!(
                "'{}' is password-protected. Unlock it before running this operation.",
                info.file_name
            )));
        }
        if let Some(err) = info.error_message {
            return Err(SafeSaveError::io_error(format!(
                "Failed reading '{}': {err}",
                info.file_name
            )));
        }

        let zero_pwd = zeroize_optional_password(src.password.clone());

        let normalized_bytes = pdf_engine
            .with_pdfium(|pdfium| {
                let pwd_ref = zero_pwd.as_ref().map(|z| z.as_str());
                let mut doc = pdfium
                    .load_pdf_from_file(src_path, pwd_ref)
                    .map_err(|e| format!("Could not open '{}': {}", info.file_name, friendly_pdfium_error(&e)))?;
                if pwd_ref.is_some() || info.is_encrypted {
                    let mut clean_doc = pdfium
                        .create_new_pdf()
                        .map_err(|e| format!("Failed creating unlocked working PDF: {e}"))?;
                    clean_doc
                        .pages_mut()
                        .append(&mut doc)
                        .map_err(|e| format!("Failed importing unlocked pages: {e}"))?;
                    clean_doc
                        .save_to_bytes()
                        .map_err(|e| format!("Failed serializing unlocked '{}': {e}", info.file_name))
                } else {
                    doc.save_to_bytes()
                        .map_err(|e| format!("Failed normalizing '{}': {e}", info.file_name))
                }
            })
            .map_err(SafeSaveError::io_error)?;

        prepared_list.push((
            src.source_id.clone(),
            PreparedSource {
                normalized_bytes,
                page_count: info.pages.len() as u32,
                bookmarks: info.bookmarks,
            },
        ));
    }

    // 2. If merging 2+ source documents, detect & namespace colliding AcroForm root field `/T` names
    //    so merged form copies never overwrite each other's values.
    if prepared_list.len() > 1 {
        namespace_colliding_acroform_fields(&mut prepared_list);
    }

    Ok(prepared_list.into_iter().collect())
}

fn build_assembled_pdf_bytes_from_prepared(
    pdf_engine: &PdfEngine,
    prepared_map: &HashMap<String, PreparedSource>,
    source_order: &[String],
    items: &[PageRecipeItem],
) -> Result<(Vec<u8>, u32), SafeSaveError> {
    if items.is_empty() {
        return Err(SafeSaveError::verify_failed(
            "Output PDF must contain at least 1 page.",
        ));
    }

    // Pre-validate every recipe item and build `(source_id, source_page_idx) -> first_dest_page_idx`
    // mapping for bookmark remapping.
    let mut page_dest_map: HashMap<(String, u32), u32> = HashMap::new();
    for (dest_idx, item) in items.iter().enumerate() {
        match item {
            PageRecipeItem::Source {
                source_id,
                page_index,
                ..
            } => {
                let Some(src) = prepared_map.get(source_id) else {
                    return Err(SafeSaveError::io_error(format!(
                        "Unknown source document reference '{source_id}'."
                    )));
                };
                if *page_index >= src.page_count {
                    return Err(SafeSaveError::io_error(format!(
                        "Page {} is out of bounds for source document (has {} pages).",
                        page_index + 1,
                        src.page_count
                    )));
                }
                page_dest_map
                    .entry((source_id.clone(), *page_index))
                    .or_insert(dest_idx as u32);
            }
            PageRecipeItem::Blank {
                width_pts,
                height_pts,
                ..
            } => {
                if *width_pts < 18.0 || *height_pts < 18.0 {
                    return Err(SafeSaveError::io_error(
                        "Blank page dimensions must be at least 18x18 points.",
                    ));
                }
            }
        }
    }

    // 3. Assemble output pages & apply extra rotations inside PDFium
    let raw_assembled_bytes = pdf_engine
        .with_pdfium(|pdfium| {
            let mut dest_doc = pdfium
                .create_new_pdf()
                .map_err(|e| format!("Failed creating output PDF: {e}"))?;

            let mut loaded_sources: HashMap<&str, PdfDocument<'_>> = HashMap::new();
            for (src_id, prep) in prepared_map {
                let doc = pdfium
                    .load_pdf_from_byte_slice(&prep.normalized_bytes, None)
                    .map_err(|e| friendly_pdfium_error(&e))?;
                loaded_sources.insert(src_id.as_str(), doc);
            }

            for (dest_idx, item) in items.iter().enumerate() {
                let dest_u16 = u16::try_from(dest_idx)
                    .map_err(|_| "Output PDF exceeds maximum supported page count.".to_string())?;

                match item {
                    PageRecipeItem::Source {
                        source_id,
                        page_index,
                        extra_rotation_degrees,
                    } => {
                        let src_doc = loaded_sources
                            .get(source_id.as_str())
                            .ok_or_else(|| format!("Missing loaded source '{source_id}'"))?;
                        let src_page_u16 = u16::try_from(*page_index)
                            .map_err(|_| "Source page index overflow".to_string())?;

                        dest_doc
                            .pages_mut()
                            .copy_page_from_document(src_doc, src_page_u16, dest_u16)
                            .map_err(|e| {
                                format!(
                                    "Failed copying page {} from '{source_id}': {e}",
                                    page_index + 1
                                )
                            })?;

                        if extra_rotation_degrees.rem_euclid(360) != 0 {
                            let mut out_page = dest_doc
                                .pages_mut()
                                .get(dest_u16)
                                .map_err(|e| format!("Failed accessing copied page: {e}"))?;
                            let base_deg = out_page
                                .rotation()
                                .map(|r| r.as_degrees() as i32)
                                .unwrap_or(0);
                            out_page.set_rotation(degrees_to_pdfium_rotation(
                                base_deg + *extra_rotation_degrees,
                            ));
                        }
                    }
                    PageRecipeItem::Blank {
                        width_pts,
                        height_pts,
                        extra_rotation_degrees,
                    } => {
                        let size = PdfPagePaperSize::from_points(
                            PdfPoints::new(*width_pts),
                            PdfPoints::new(*height_pts),
                        );
                        let mut page = dest_doc
                            .pages_mut()
                            .create_page_at_index(size, dest_u16)
                            .map_err(|e| format!("Failed inserting blank page: {e}"))?;
                        if extra_rotation_degrees.rem_euclid(360) != 0 {
                            page.set_rotation(degrees_to_pdfium_rotation(*extra_rotation_degrees));
                        }
                    }
                }
            }

            dest_doc
                .save_to_bytes()
                .map_err(|e| format!("Failed serializing assembled PDF: {e}"))
        })
        .map_err(SafeSaveError::io_error)?;

    // 4. Remap & attach surviving Bookmarks / Outlines across sources
    let mut remapped_bookmarks = Vec::new();
    for src_id in source_order {
        if let Some(prep) = prepared_map.get(src_id) {
            let mapped = remap_bookmark_nodes(&prep.bookmarks, src_id, &page_dest_map);
            remapped_bookmarks.extend(mapped);
        }
    }

    let final_bytes = finalize_assembled_catalog_with_lopdf(
        &raw_assembled_bytes,
        &remapped_bookmarks,
    )
    .unwrap_or(raw_assembled_bytes);

    Ok((final_bytes, items.len() as u32))
}

/// Attaches remapped bookmarks and ensures Catalog `/AcroForm /Fields` includes all
/// surviving widget annotations across merged pages so combined forms stay fillable.
fn finalize_assembled_catalog_with_lopdf(
    pdf_bytes: &[u8],
    bookmarks: &[PdfBookmarkNode],
) -> Result<Vec<u8>, String> {
    let mut doc = LoDocument::load_mem(pdf_bytes)
        .map_err(|e| format!("Failed parsing assembled PDF for catalog finalization: {e}"))?;

    let mut modified = crate::pdf::common::replace_pdfium_info_branding(&mut doc);

    // 1. Rebuild /AcroForm /Fields when pages contain widget annotations
    let mut widget_refs: Vec<Object> = Vec::new();
    let mut seen_widgets: HashSet<ObjectId> = HashSet::new();
    let pages = doc.get_pages();
    for &page_id in pages.values() {
        let Ok(page_dict) = doc.get_dictionary(page_id) else {
            continue;
        };
        let Ok(annots_obj) = page_dict.get(b"Annots") else {
            continue;
        };
        let Ok((_, Object::Array(annots))) = doc.dereference(annots_obj) else {
            continue;
        };
        for annot in annots {
            if let Object::Reference(annot_id) = annot {
                if seen_widgets.contains(annot_id) {
                    continue;
                }
                if let Ok(annot_dict) = doc.get_dictionary(*annot_id) {
                    let is_widget = annot_dict
                        .get(b"Subtype")
                        .and_then(Object::as_name)
                        .map(|n| n == b"Widget")
                        .unwrap_or(false);
                    if is_widget {
                        // Prefer top-level field parent if present, otherwise the widget itself.
                        let field_id = match annot_dict.get(b"Parent") {
                            Ok(Object::Reference(parent_id)) => *parent_id,
                            _ => *annot_id,
                        };
                        if seen_widgets.insert(field_id) {
                            widget_refs.push(Object::Reference(field_id));
                        }
                    }
                }
            }
        }
    }

    if !widget_refs.is_empty() {
        let mut acro_dict = doc
            .catalog()
            .ok()
            .and_then(|c| c.get(b"AcroForm").ok())
            .and_then(|o| doc.dereference(o).ok())
            .and_then(|(_, o)| o.as_dict().ok())
            .cloned()
            .unwrap_or_else(| | dictionary! {});

        // Preserve any existing root fields while appending missing surviving widget fields
        let mut merged_fields: Vec<Object> = Vec::new();
        let mut added_ids: HashSet<ObjectId> = HashSet::new();
        if let Ok(existing_obj) = acro_dict.get(b"Fields") {
            if let Ok((_, Object::Array(arr))) = doc.dereference(existing_obj) {
                for item in arr {
                    if let Object::Reference(fid) = item {
                        if added_ids.insert(*fid) {
                            merged_fields.push(Object::Reference(*fid));
                        }
                    }
                }
            }
        }
        for w in widget_refs {
            if let Object::Reference(fid) = w {
                if added_ids.insert(fid) {
                    merged_fields.push(Object::Reference(fid));
                }
            }
        }
        acro_dict.set("Fields", Object::Array(merged_fields));
        acro_dict.set("NeedAppearances", Object::Boolean(true));
        let acro_id = doc.add_object(Object::Dictionary(acro_dict));
        if let Ok(catalog) = doc.catalog_mut() {
            catalog.set("AcroForm", Object::Reference(acro_id));
            modified = true;
        }
    }

    if !bookmarks.is_empty() {
        let with_acro = if modified {
            normalize_lopdf_for_save(&mut doc);
            let mut tmp = Vec::new();
            doc.save_to(&mut tmp)
                .map_err(|e| format!("Failed saving AcroForm merge: {e}"))?;
            tmp
        } else {
            pdf_bytes.to_vec()
        };
        return inject_bookmarks_with_lopdf(&with_acro, bookmarks);
    }

    if !modified {
        return Ok(pdf_bytes.to_vec());
    }

    normalize_lopdf_for_save(&mut doc);
    let mut out = Vec::new();
    doc.save_to(&mut out)
        .map_err(|e| format!("Failed saving finalized catalog PDF: {e}"))?;
    Ok(out)
}

/// Assembles pages (for Merge PDF or Organize Pages) and commits atomically via `SaveMode`.
pub fn execute_assemble_and_save(
    pdf_engine: &PdfEngine,
    sources: &[SourcePdfInput],
    items: &[PageRecipeItem],
    save_mode: SaveMode,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    let (bytes, expected_pages) = build_assembled_pdf_bytes(pdf_engine, sources, items)?;
    commit_pdf_bytes_safely(&bytes, expected_pages, save_mode, pdf_engine)
}

/// Splits a single PDF according to `split_spec`, writing either 1 extracted PDF
/// (when `single_output_file` is supplied) or multiple collision-safe slice PDFs into
/// `output_dir` (creating `<stem>_split\` automatically when `create_subfolder == true`).
pub fn execute_split_pdf(
    pdf_engine: &PdfEngine,
    source: &SourcePdfInput,
    split_spec: &SplitModeSpec,
    single_output_file: Option<&Path>,
    output_dir: Option<&Path>,
    create_subfolder: bool,
) -> Result<SplitExecutionResult, SafeSaveError> {
    let src_path = Path::new(&source.path);
    if !src_path.is_file() {
        return Err(SafeSaveError::io_error("Source PDF does not exist on disk."));
    }

    let info = pdf_engine.get_document_info(src_path, source.password.clone());
    if info.needs_password {
        return Err(SafeSaveError::io_error(
            "This PDF is password-protected. Enter its password first.",
        ));
    }
    if let Some(err) = info.error_message {
        return Err(SafeSaveError::io_error(err));
    }

    let total_pages = info.pages.len() as u32;
    if total_pages <= 1 {
        return Err(SafeSaveError::io_error(
            "This PDF only has 1 page and cannot be split.",
        ));
    }

    let stem = src_path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "document".to_string());

    // Build slices: Vec<(suggested_filename_suffix, Vec<0-based page indices>)>
    let slices: Vec<(String, Vec<u32>)> = match split_spec {
        SplitModeSpec::CustomRanges {
            range_expr,
            merge_into_single_pdf,
        } => {
            let parsed =
                parse_page_ranges(range_expr, total_pages).map_err(SafeSaveError::io_error)?;
            if *merge_into_single_pdf {
                let mut combined = Vec::new();
                for (start, end) in parsed {
                    for p in start..=end {
                        combined.push(p - 1);
                    }
                }
                vec![("_extracted".to_string(), combined)]
            } else {
                parsed
                    .into_iter()
                    .map(|(start, end)| {
                        let suffix = if start == end {
                            format!("_p{start}")
                        } else {
                            format!("_p{start}-{end}")
                        };
                        let pages: Vec<u32> = ((start - 1)..=(end - 1)).collect();
                        (suffix, pages)
                    })
                    .collect()
            }
        }
        SplitModeSpec::FixedInterval { every_n_pages } => {
            if *every_n_pages == 0 {
                return Err(SafeSaveError::io_error(
                    "Interval must be at least 1 page.",
                ));
            }
            let mut out = Vec::new();
            let mut start = 1u32;
            while start <= total_pages {
                let end = (start + *every_n_pages - 1).min(total_pages);
                let suffix = if start == end {
                    format!("_p{start}")
                } else {
                    format!("_p{start}-{end}")
                };
                let pages: Vec<u32> = ((start - 1)..=(end - 1)).collect();
                out.push((suffix, pages));
                start = end + 1;
            }
            out
        }
        SplitModeSpec::BurstPages { selected_pages } => {
            let width = total_pages.to_string().len().max(2);
            let pages_1based: Vec<u32> = if selected_pages.is_empty() {
                (1..=total_pages).collect()
            } else {
                let mut list = Vec::with_capacity(selected_pages.len());
                for &p in selected_pages {
                    if p == 0 || p > total_pages {
                        return Err(SafeSaveError::io_error(format!(
                            "Selected page {p} is out of range (1..={total_pages})."
                        )));
                    }
                    list.push(p);
                }
                list
            };
            pages_1based
                .into_iter()
                .map(|p| (format!("_p{p:0width$}", width = width), vec![p - 1]))
                .collect()
        }
    };

    if slices.is_empty() {
        return Err(SafeSaveError::io_error("No pages selected to split."));
    }

    let sources_slice = std::slice::from_ref(source);

    // Single-file output path mode
    if slices.len() == 1 {
        if let Some(explicit_file) = single_output_file {
            let items: Vec<PageRecipeItem> = slices[0]
                .1
                .iter()
                .map(|&idx| PageRecipeItem::Source {
                    source_id: source.source_id.clone(),
                    page_index: idx,
                    extra_rotation_degrees: 0,
                })
                .collect();
            let outcome = execute_assemble_and_save(
                pdf_engine,
                sources_slice,
                &items,
                SaveMode::SaveAsCopy {
                    destination_path: explicit_file.to_path_buf(),
                },
            )?;
            let dir_str = explicit_file
                .parent()
                .map(normalize_path_str)
                .unwrap_or_default();
            return Ok(SplitExecutionResult {
                output_dir: dir_str,
                files: vec![outcome],
            });
        }
    }

    // Multi-file directory mode
    let base_dir = output_dir
        .or_else(|| src_path.parent())
        .ok_or_else(|| SafeSaveError::io_error("No destination directory specified."))?;

    if !base_dir.is_dir() {
        return Err(SafeSaveError::io_error(format!(
            "Destination directory does not exist: {:?}",
            base_dir
        )));
    }

    let final_dir: PathBuf = if create_subfolder && slices.len() > 1 {
        let sub = suggest_non_colliding_dir_path(base_dir, &format!("{stem}_split"));
        fs::create_dir_all(&sub).map_err(|e| {
            SafeSaveError::io_error(format!("Failed creating split subfolder {:?}: {e}", sub))
        })?;
        sub
    } else {
        base_dir.to_path_buf()
    };

    let virtual_stem_anchor = final_dir.join(format!("{stem}.pdf"));
    // Load & normalize source PDF ONCE outside the slice loop (O(N) instead of O(N^2))
    let prepared_map = prepare_sources_for_assembly(pdf_engine, sources_slice)?;
    let source_order = vec![source.source_id.clone()];
    let mut outcomes = Vec::with_capacity(slices.len());

    for (suffix, page_indices) in slices {
        let items: Vec<PageRecipeItem> = page_indices
            .into_iter()
            .map(|idx| PageRecipeItem::Source {
                source_id: source.source_id.clone(),
                page_index: idx,
                extra_rotation_degrees: 0,
            })
            .collect();

        let target_path = suggest_non_colliding_copy_path(&virtual_stem_anchor, &suffix);
        let (pdf_bytes, page_count) = build_assembled_pdf_bytes_from_prepared(
            pdf_engine,
            &prepared_map,
            &source_order,
            &items,
        )?;
        let outcome = commit_pdf_bytes_safely(
            &pdf_bytes,
            page_count,
            SaveMode::SaveAsCopy {
                destination_path: target_path,
            },
            pdf_engine,
        )?;
        outcomes.push(outcome);
    }

    Ok(SplitExecutionResult {
        output_dir: normalize_path_str(&final_dir),
        files: outcomes,
    })
}

fn degrees_to_pdfium_rotation(deg: i32) -> PdfPageRenderRotation {
    match deg.rem_euclid(360) {
        90 => PdfPageRenderRotation::Degrees90,
        180 => PdfPageRenderRotation::Degrees180,
        270 => PdfPageRenderRotation::Degrees270,
        _ => PdfPageRenderRotation::None,
    }
}

fn remap_bookmark_nodes(
    nodes: &[PdfBookmarkNode],
    source_id: &str,
    page_dest_map: &HashMap<(String, u32), u32>,
) -> Vec<PdfBookmarkNode> {
    let mut out = Vec::new();
    for node in nodes {
        let mapped_children = remap_bookmark_nodes(&node.children, source_id, page_dest_map);
        let direct_target = node
            .page_index
            .and_then(|src_idx| page_dest_map.get(&(source_id.to_string(), src_idx)).copied());

        // Keep bookmark if its target page survived OR if any child bookmark survived
        let effective_target =
            direct_target.or_else(|| mapped_children.iter().find_map(|c| c.page_index));

        if effective_target.is_some() || !mapped_children.is_empty() {
            out.push(PdfBookmarkNode {
                title: node.title.clone(),
                page_index: effective_target,
                children: mapped_children,
            });
        }
    }
    out
}

fn encode_pdf_text_string(text: &str) -> Object {
    if text.is_ascii() {
        Object::string_literal(text)
    } else {
        // ISO 32000-1 UTF-16BE with BOM (\xFE\xFF) for full Unicode bookmark fidelity
        let mut bytes = Vec::with_capacity(2 + text.len() * 2);
        bytes.push(0xFE);
        bytes.push(0xFF);
        for unit in text.encode_utf16() {
            bytes.extend_from_slice(&unit.to_be_bytes());
        }
        Object::String(bytes, StringFormat::Hexadecimal)
    }
}

/// Attaches a recursive `/Outlines` bookmark tree into an assembled PDF via `lopdf`.
pub fn inject_bookmarks_with_lopdf(
    pdf_bytes: &[u8],
    bookmarks: &[PdfBookmarkNode],
) -> Result<Vec<u8>, String> {
    if bookmarks.is_empty() {
        return Ok(pdf_bytes.to_vec());
    }

    let mut doc = LoDocument::load_mem(pdf_bytes)
        .map_err(|e| format!("lopdf failed loading assembled bytes: {e}"))?;

    // `get_pages()` maps 1-based page number -> page ObjectId
    let pages_map = doc.get_pages();
    let outlines_root_id = doc.new_object_id();

    let (first_id, last_id, total_visible) =
        insert_outline_siblings(&mut doc, outlines_root_id, bookmarks, &pages_map);

    if let (Some(first), Some(last)) = (first_id, last_id) {
        let outlines_dict = dictionary! {
            "Type" => "Outlines",
            "First" => first,
            "Last" => last,
            "Count" => total_visible as i64,
        };
        doc.objects
            .insert(outlines_root_id, Object::Dictionary(outlines_dict));

        let catalog = doc
            .catalog_mut()
            .map_err(|e| format!("lopdf catalog_mut failed: {e}"))?;
        catalog.set("Outlines", outlines_root_id);

        normalize_lopdf_for_save(&mut doc);
        let mut out_buf = Vec::with_capacity(pdf_bytes.len() + 1024);
        doc.save_to(&mut out_buf)
            .map_err(|e| format!("lopdf save_to failed: {e}"))?;
        Ok(out_buf)
    } else {
        Ok(pdf_bytes.to_vec())
    }
}

fn insert_outline_siblings(
    doc: &mut LoDocument,
    parent_id: ObjectId,
    nodes: &[PdfBookmarkNode],
    pages_map: &std::collections::BTreeMap<u32, ObjectId>,
) -> (Option<ObjectId>, Option<ObjectId>, usize) {
    if nodes.is_empty() {
        return (None, None, 0);
    }

    let ids: Vec<ObjectId> = (0..nodes.len()).map(|_| doc.new_object_id()).collect();
    let mut total_count = 0usize;

    for (i, node) in nodes.iter().enumerate() {
        let this_id = ids[i];
        let (child_first, child_last, child_count) =
            insert_outline_siblings(doc, this_id, &node.children, pages_map);

        let mut item_dict = lopdf::Dictionary::new();
        item_dict.set("Title", encode_pdf_text_string(&node.title));
        item_dict.set("Parent", parent_id);

        if i > 0 {
            item_dict.set("Prev", ids[i - 1]);
        }
        if i + 1 < ids.len() {
            item_dict.set("Next", ids[i + 1]);
        }
        if let (Some(cf), Some(cl)) = (child_first, child_last) {
            item_dict.set("First", cf);
            item_dict.set("Last", cl);
            item_dict.set("Count", child_count as i64);
        }

        if let Some(page_idx_0) = node.page_index {
            if let Some(&page_obj_id) = pages_map.get(&(page_idx_0 + 1)) {
                item_dict.set(
                    "Dest",
                    Object::Array(vec![
                        Object::Reference(page_obj_id),
                        Object::Name(b"Fit".to_vec()),
                    ]),
                );
            }
        }

        doc.objects.insert(this_id, Object::Dictionary(item_dict));
        total_count += 1 + child_count;
    }

    (ids.first().copied(), ids.last().copied(), total_count)
}

/// Detects top-level `/AcroForm /Fields` `/T` field-name collisions across 2+ source PDFs
/// and prefixes colliding field names per document (`doc1_<name>`, `doc2_<name>`) in memory.
fn namespace_colliding_acroform_fields(sources: &mut [(String, PreparedSource)]) {
    let mut parsed_docs: Vec<Option<LoDocument>> = Vec::with_capacity(sources.len());
    let mut name_occurrences: HashMap<Vec<u8>, usize> = HashMap::new();

    for (_, prep) in sources.iter() {
        match LoDocument::load_mem(&prep.normalized_bytes) {
            Ok(doc) => {
                let names = collect_root_acroform_field_names(&doc);
                for n in names {
                    *name_occurrences.entry(n).or_insert(0) += 1;
                }
                parsed_docs.push(Some(doc));
            }
            Err(_) => parsed_docs.push(None),
        }
    }

    let colliding: HashSet<Vec<u8>> = name_occurrences
        .into_iter()
        .filter_map(|(k, count)| if count > 1 { Some(k) } else { None })
        .collect();

    if colliding.is_empty() {
        return;
    }

    for (doc_idx, ((_, prep), opt_doc)) in sources.iter_mut().zip(parsed_docs).enumerate() {
        let Some(mut doc) = opt_doc else {
            continue;
        };
        let prefix = format!("doc{}_", doc_idx + 1);
        if prefix_colliding_root_fields(&mut doc, &colliding, prefix.as_bytes()) {
            normalize_lopdf_for_save(&mut doc);
            let mut buf = Vec::with_capacity(prep.normalized_bytes.len() + 256);
            if doc.save_to(&mut buf).is_ok() {
                prep.normalized_bytes = buf;
            }
        }
    }
}

fn collect_root_acroform_field_names(doc: &LoDocument) -> HashSet<Vec<u8>> {
    let mut names = HashSet::new();
    let Ok(catalog) = doc.catalog() else {
        return names;
    };
    let Ok(acro_obj) = catalog.get(b"AcroForm") else {
        return names;
    };
    let Ok(acro_dict) = doc.dereference(acro_obj).and_then(|(_, o)| o.as_dict()) else {
        return names;
    };
    let Ok(fields_obj) = acro_dict.get(b"Fields") else {
        return names;
    };
    let Ok(fields_arr) = doc.dereference(fields_obj).and_then(|(_, o)| o.as_array()) else {
        return names;
    };

    for field_ref in fields_arr {
        if let Ok((_, Object::Dictionary(d))) = doc.dereference(field_ref) {
            if let Ok(Object::String(bytes, _)) = d.get(b"T") {
                names.insert(bytes.clone());
            }
        }
    }
    names
}

fn prefix_colliding_root_fields(
    doc: &mut LoDocument,
    colliding: &HashSet<Vec<u8>>,
    prefix: &[u8],
) -> bool {
    let field_ids: Vec<ObjectId> = {
        let Ok(catalog) = doc.catalog() else {
            return false;
        };
        let Ok(acro_obj) = catalog.get(b"AcroForm") else {
            return false;
        };
        let Ok(acro_dict) = doc.dereference(acro_obj).and_then(|(_, o)| o.as_dict()) else {
            return false;
        };
        let Ok(fields_obj) = acro_dict.get(b"Fields") else {
            return false;
        };
        let Ok(fields_arr) = doc.dereference(fields_obj).and_then(|(_, o)| o.as_array()) else {
            return false;
        };
        fields_arr
            .iter()
            .filter_map(|o| o.as_reference().ok())
            .collect()
    };

    let mut mutated = false;
    for fid in field_ids {
        if let Ok(dict) = doc.get_object_mut(fid).and_then(|o| o.as_dict_mut()) {
            if let Ok(Object::String(existing_name, fmt)) = dict.get(b"T").cloned() {
                if colliding.contains(&existing_name) {
                    let new_name = if existing_name.starts_with(&[0xFE, 0xFF]) {
                        // Preserve UTF-16BE BOM and encode ASCII prefix as UTF-16BE units
                        let mut utf16 = Vec::with_capacity(existing_name.len() + prefix.len() * 2);
                        utf16.extend_from_slice(&[0xFE, 0xFF]);
                        for &b in prefix {
                            utf16.push(0x00);
                            utf16.push(b);
                        }
                        utf16.extend_from_slice(&existing_name[2..]);
                        utf16
                    } else {
                        let mut ascii = Vec::with_capacity(prefix.len() + existing_name.len());
                        ascii.extend_from_slice(prefix);
                        ascii.extend_from_slice(&existing_name);
                        ascii
                    };
                    dict.set("T", Object::String(new_name, fmt));
                    mutated = true;
                }
            }
        }
    }
    mutated
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_sample_pdf_with_bookmarks(
        engine: &PdfEngine,
        path: &Path,
        page_sizes: &[(f32, f32)],
        bookmarks: &[PdfBookmarkNode],
    ) {
        let raw = engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                for &(w, h) in page_sizes {
                    doc.pages_mut()
                        .create_page_at_end(PdfPagePaperSize::from_points(
                            PdfPoints::new(w),
                            PdfPoints::new(h),
                        ))
                        .map_err(|e| e.to_string())?;
                }
                doc.save_to_bytes().map_err(|e| e.to_string())
            })
            .expect("create sample pdf");

        let with_bm = inject_bookmarks_with_lopdf(&raw, bookmarks).expect("inject bookmarks");
        fs::write(path, with_bm).expect("write sample pdf");
    }

    #[test]
    fn validates_page_range_parser_edge_cases() {
        assert_eq!(
            parse_page_ranges("1-3, 5, 8 - 10", 10).unwrap(),
            vec![(1, 3), (5, 5), (8, 10)]
        );
        assert!(parse_page_ranges("", 10).is_err());
        assert!(parse_page_ranges("0-2", 10).is_err());
        assert!(parse_page_ranges("5-3", 10).is_err());
        assert!(parse_page_ranges("1-11", 10).is_err());
    }

    #[test]
    fn merges_mixed_dimensions_rotates_remaps_unicode_bookmarks_and_splits_cleanly() {
        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");

        let pdf_a = tmp.path().join("doc_a.pdf");
        let pdf_b = tmp.path().join("doc_b.pdf");

        // Doc A: 2 Portrait A4 pages + Unicode bookmark pointing to page 2 (index 1)
        create_sample_pdf_with_bookmarks(
            &engine,
            &pdf_a,
            &[(595.0, 842.0), (595.0, 842.0)],
            &[PdfBookmarkNode {
                title: "Résumé — Section 2".to_string(),
                page_index: Some(1),
                children: vec![],
            }],
        );

        // Doc B: 2 Landscape Letter pages + bookmark pointing to page 1 (index 0)
        create_sample_pdf_with_bookmarks(
            &engine,
            &pdf_b,
            &[(792.0, 612.0), (792.0, 612.0)],
            &[PdfBookmarkNode {
                title: "Appendix Diagram".to_string(),
                page_index: Some(0),
                children: vec![],
            }],
        );

        let sources = vec![
            SourcePdfInput {
                source_id: "A".to_string(),
                path: pdf_a.to_string_lossy().into_owned(),
                password: None,
            },
            SourcePdfInput {
                source_id: "B".to_string(),
                path: pdf_b.to_string_lossy().into_owned(),
                password: None,
            },
        ];

        // Interleave: B[0], A[1] (rotated +90 deg), Blank(300x400), B[1]
        let recipe = vec![
            PageRecipeItem::Source {
                source_id: "B".to_string(),
                page_index: 0,
                extra_rotation_degrees: 0,
            },
            PageRecipeItem::Source {
                source_id: "A".to_string(),
                page_index: 1,
                extra_rotation_degrees: 90,
            },
            PageRecipeItem::Blank {
                width_pts: 300.0,
                height_pts: 400.0,
                extra_rotation_degrees: 0,
            },
            PageRecipeItem::Source {
                source_id: "B".to_string(),
                page_index: 1,
                extra_rotation_degrees: 0,
            },
        ];

        let merged_out = tmp.path().join("merged.pdf");
        let save_res = execute_assemble_and_save(
            &engine,
            &sources,
            &recipe,
            SaveMode::SaveAsCopy {
                destination_path: merged_out.clone(),
            },
        )
        .expect("merge save");
        assert_eq!(save_res.page_count, 4);

        // Verify merged dimensions, +90 rotation on page index 1, and remapped bookmarks!
        let merged_info = engine.get_document_info(&merged_out, None);
        assert_eq!(merged_info.pages.len(), 4);
        assert_eq!(merged_info.pages[0].width_pts.round(), 792.0);
        assert_eq!(merged_info.pages[1].rotation_degrees, 90);
        assert_eq!(merged_info.pages[2].width_pts.round(), 300.0);

        assert_eq!(merged_info.bookmarks.len(), 2);
        let resume_bm = merged_info
            .bookmarks
            .iter()
            .find(|b| b.title.contains("Résumé"))
            .expect("unicode bookmark");
        // A[1] was placed at output index 1!
        assert_eq!(resume_bm.page_index, Some(1));

        let appendix_bm = merged_info
            .bookmarks
            .iter()
            .find(|b| b.title == "Appendix Diagram")
            .expect("appendix bookmark");
        // B[0] was placed at output index 0!
        assert_eq!(appendix_bm.page_index, Some(0));

        // Now split the 4-page merged PDF into 4 separate 1-page files inside `<stem>_split\`
        let split_res = execute_split_pdf(
            &engine,
            &SourcePdfInput {
                source_id: "M".to_string(),
                path: merged_out.to_string_lossy().into_owned(),
                password: None,
            },
            &SplitModeSpec::BurstPages {
                selected_pages: vec![],
            },
            None,
            Some(tmp.path()),
            true,
        )
        .expect("burst split");

        assert_eq!(split_res.files.len(), 4);
        assert!(split_res.output_dir.ends_with("merged_split"));
        // Slice 2 (output of original merged index 1) should retain "Résumé — Section 2" mapped to page 0!
        let slice2_info =
            engine.get_document_info(Path::new(&split_res.files[1].saved_path), None);
        assert_eq!(slice2_info.pages.len(), 1);
        assert_eq!(slice2_info.bookmarks.len(), 1);
        assert_eq!(slice2_info.bookmarks[0].page_index, Some(0));
    }

    #[test]
    fn namespaces_colliding_acroform_root_fields_on_merge() {
        let engine = PdfEngine::discover(None, None);
        let base_bytes = engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                doc.pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| e.to_string())?;
                doc.save_to_bytes().map_err(|e| e.to_string())
            })
            .expect("base bytes");

        let make_form_bytes = |unique_field: &str| -> Vec<u8> {
            let mut doc = LoDocument::load_mem(&base_bytes).expect("load lopdf");
            let shared_id = doc.add_object(dictionary! {
                "FT" => "Tx",
                "T" => Object::string_literal("CustomerName"),
                "V" => Object::string_literal("Alice"),
            });
            let unique_id = doc.add_object(dictionary! {
                "FT" => "Tx",
                "T" => Object::string_literal(unique_field),
            });
            let acro_id = doc.add_object(dictionary! {
                "Fields" => vec![Object::Reference(shared_id), Object::Reference(unique_id)],
            });
            doc.catalog_mut().unwrap().set("AcroForm", acro_id);
            let mut out = Vec::new();
            doc.save_to(&mut out).expect("save form");
            out
        };

        let mut sources = vec![
            (
                "S1".to_string(),
                PreparedSource {
                    normalized_bytes: make_form_bytes("OnlyInDoc1"),
                    page_count: 1,
                    bookmarks: vec![],
                },
            ),
            (
                "S2".to_string(),
                PreparedSource {
                    normalized_bytes: make_form_bytes("OnlyInDoc2"),
                    page_count: 1,
                    bookmarks: vec![],
                },
            ),
        ];

        namespace_colliding_acroform_fields(&mut sources);

        let doc1 = LoDocument::load_mem(&sources[0].1.normalized_bytes).unwrap();
        let doc2 = LoDocument::load_mem(&sources[1].1.normalized_bytes).unwrap();
        let names1 = collect_root_acroform_field_names(&doc1);
        let names2 = collect_root_acroform_field_names(&doc2);

        assert!(names1.contains(b"doc1_CustomerName".as_slice()));
        assert!(names1.contains(b"OnlyInDoc1".as_slice()));
        assert!(names2.contains(b"doc2_CustomerName".as_slice()));
        assert!(names2.contains(b"OnlyInDoc2".as_slice()));
    }

    #[test]
    fn preserves_utf16be_bom_when_namespacing_colliding_acroform_fields() {
        let engine = PdfEngine::discover(None, None);
        let base_bytes = engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                doc.pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| e.to_string())?;
                doc.save_to_bytes().map_err(|e| e.to_string())
            })
            .expect("base bytes");

        // UTF-16BE string for "اسم" with BOM
        let mut utf16_name = vec![0xFE, 0xFF];
        for unit in "اسم".encode_utf16() {
            utf16_name.extend_from_slice(&unit.to_be_bytes());
        }

        let make_doc = || -> Vec<u8> {
            let mut doc = LoDocument::load_mem(&base_bytes).expect("load");
            let fid = doc.add_object(dictionary! {
                "FT" => "Tx",
                "T" => Object::String(utf16_name.clone(), lopdf::StringFormat::Hexadecimal),
            });
            let acro = doc.add_object(dictionary! { "Fields" => vec![Object::Reference(fid)] });
            doc.catalog_mut().unwrap().set("AcroForm", acro);
            let mut out = Vec::new();
            doc.save_to(&mut out).expect("save");
            out
        };

        let mut sources = vec![
            (
                "A".to_string(),
                PreparedSource {
                    normalized_bytes: make_doc(),
                    page_count: 1,
                    bookmarks: vec![],
                },
            ),
            (
                "B".to_string(),
                PreparedSource {
                    normalized_bytes: make_doc(),
                    page_count: 1,
                    bookmarks: vec![],
                },
            ),
        ];

        namespace_colliding_acroform_fields(&mut sources);

        let doc1 = LoDocument::load_mem(&sources[0].1.normalized_bytes).unwrap();
        let names1 = collect_root_acroform_field_names(&doc1);
        let mut expected = vec![0xFE, 0xFF];
        for unit in "doc1_اسم".encode_utf16() {
            expected.extend_from_slice(&unit.to_be_bytes());
        }
        assert!(names1.contains(&expected));
    }
}
