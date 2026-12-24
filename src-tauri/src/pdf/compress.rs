use crate::fs_safe::transaction::{
    commit_pdf_bytes_safely, suggest_non_colliding_copy_path, SafeSaveError, SafeSaveOutcome,
    SaveMode,
};
use crate::index::db::normalize_path_str;
use crate::pdf::common::{
    encode_rgba_to_png_fast, normalize_lopdf_for_save, zeroize_optional_password,
};
use crate::pdf::engine::PdfEngine;
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::{self, FilterType as ResizeFilter};
use image::{ColorType, DynamicImage, GrayImage, ImageFormat, RgbImage};
use lopdf::{Dictionary, Document as LoDocument, Object, ObjectId};
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CompressionMode {
    HighQuality,
    Balanced,
    Maximum,
    #[serde(rename_all = "camelCase")]
    TargetMaxMb { max_mb: f64 },
}

#[derive(Debug, Clone, Copy)]
struct CompressionTier {
    downsample_above_dpi: f32,
    target_dpi: f32,
    jpeg_quality: u8,
    strip_bloat_metadata: bool,
}

impl CompressionTier {
    fn from_preset(mode: CompressionMode) -> Self {
        match mode {
            CompressionMode::HighQuality => Self {
                downsample_above_dpi: 220.0,
                target_dpi: 200.0,
                jpeg_quality: 82,
                strip_bloat_metadata: false,
            },
            CompressionMode::Balanced => Self {
                downsample_above_dpi: 160.0,
                target_dpi: 144.0,
                jpeg_quality: 70,
                strip_bloat_metadata: true,
            },
            CompressionMode::Maximum => Self {
                downsample_above_dpi: 110.0,
                target_dpi: 96.0,
                jpeg_quality: 52,
                strip_bloat_metadata: true,
            },
            CompressionMode::TargetMaxMb { .. } => Self {
                downsample_above_dpi: 160.0,
                target_dpi: 144.0,
                jpeg_quality: 70,
                strip_bloat_metadata: true,
            },
        }
    }
}

/// Strict portal byte budget: `max_mb * 990,000` bytes (e.g. `1,980,000` bytes for `2.0 MB`),
/// ensuring acceptance on BOTH decimal (`2,000,000` B) and binary (`2,097,152` B) portals.
pub fn portal_target_ceiling_bytes(max_mb: f64) -> u64 {
    let clamped_mb = max_mb.clamp(0.1, 500.0);
    ((clamped_mb * 990_000.0).round() as u64).max(25_000)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressInputItem {
    pub path: String,
    pub password: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressionAnalysisItem {
    pub preview_id: String,
    pub source_path: String,
    pub file_name: String,
    pub page_count: u32,
    pub original_bytes: u64,
    pub compressed_bytes: u64,
    pub saved_bytes: u64,
    pub saved_percent: f32,
    pub already_optimal: bool,
    pub target_ceiling_bytes: Option<u64>,
    pub reached_target: bool,
    pub is_encrypted: bool,
}

pub struct CachedCompressionEntry {
    pub source_path: String,
    pub page_count: u32,
    pub compressed_bytes: Arc<Vec<u8>>,
}

/// Lightweight cooperative cancellation token checked across compression loops.
#[derive(Clone)]
pub struct CompressionCancelToken {
    generation: Arc<AtomicU64>,
    expected: u64,
}

impl CompressionCancelToken {
    pub fn never() -> Self {
        Self {
            generation: Arc::new(AtomicU64::new(0)),
            expected: 0,
        }
    }

    #[inline]
    pub fn is_cancelled(&self) -> bool {
        self.generation.load(Ordering::Acquire) != self.expected
    }

    #[inline]
    pub fn check(&self) -> Result<(), SafeSaveError> {
        if self.is_cancelled() {
            Err(SafeSaveError::cancelled())
        } else {
            Ok(())
        }
    }
}

/// Coordinates active compression jobs so starting a new run or cancelling
/// immediately aborts any previous in-flight compression worker.
pub struct CompressionCancelController {
    generation: Arc<AtomicU64>,
}

impl CompressionCancelController {
    pub fn new() -> Self {
        Self {
            generation: Arc::new(AtomicU64::new(0)),
        }
    }

    /// Cancels any previous job and returns a fresh token for the new job.
    pub fn begin_job(&self) -> CompressionCancelToken {
        let next = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        CompressionCancelToken {
            generation: Arc::clone(&self.generation),
            expected: next,
        }
    }

    /// Cancels any currently running compression job.
    pub fn cancel_active(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
    }
}

/// Bounded in-memory cache of analyzed compressed PDF buffers so users can
/// inspect side-by-side Before/After page renders and commit saves instantaneously
/// without writing temporary unapproved files to disk.
struct CompressionCacheInner {
    order: VecDeque<String>,
    entries: HashMap<String, CachedCompressionEntry>,
    total_bytes: usize,
}

pub struct CompressionPreviewCache {
    inner: Mutex<CompressionCacheInner>,
    max_entries: usize,
    max_bytes: usize,
}

impl CompressionPreviewCache {
    pub fn new(max_entries: usize) -> Self {
        Self::with_limits(max_entries, 64 * 1024 * 1024)
    }

    pub fn with_limits(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            inner: Mutex::new(CompressionCacheInner {
                order: VecDeque::new(),
                entries: HashMap::new(),
                total_bytes: 0,
            }),
            max_entries: max_entries.max(4),
            max_bytes: max_bytes.max(1024 * 1024),
        }
    }

    pub fn insert(&self, entry: CachedCompressionEntry) -> String {
        let id = format!("cmp_{}", Uuid::new_v4().simple());
        let entry_len = entry.compressed_bytes.len();
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        while (!guard.order.is_empty())
            && (guard.order.len() >= self.max_entries
                || guard.total_bytes.saturating_add(entry_len) > self.max_bytes)
        {
            if let Some(oldest) = guard.order.pop_front() {
                if let Some(removed) = guard.entries.remove(&oldest) {
                    guard.total_bytes = guard
                        .total_bytes
                        .saturating_sub(removed.compressed_bytes.len());
                }
            }
        }
        guard.total_bytes = guard.total_bytes.saturating_add(entry_len);
        guard.order.push_back(id.clone());
        guard.entries.insert(id.clone(), entry);
        id
    }

    pub fn get_bytes(&self, preview_id: &str) -> Option<(String, u32, Arc<Vec<u8>>)> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.entries.get(preview_id).map(|e| {
            (
                e.source_path.clone(),
                e.page_count,
                Arc::clone(&e.compressed_bytes),
            )
        })
    }

    pub fn clear(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.order.clear();
        guard.entries.clear();
        guard.total_bytes = 0;
    }
}

struct DecodedImageCandidate {
    obj_id: ObjectId,
    orig_width: u32,
    orig_height: u32,
    orig_stream_len: usize,
    is_grayscale: bool,
    is_smask: bool,
    linked_smask_id: Option<ObjectId>,
    display_w_inches: f32,
    display_h_inches: f32,
    image: DynamicImage,
}

/// Compresses a single PDF in memory according to `mode`, guaranteeing:
/// 1. Vector text, fonts, and vector graphics stay 100% untouched, sharp, and searchable.
/// 2. Soft-mask (`/SMask`) transparency channels stay lossless Flate-encoded without black boxes.
/// 3. Output byte length is NEVER larger than the original file (`already_optimal = true` fallback).
/// 4. Output parses cleanly in PDFium with the exact same page count.
pub fn compress_pdf_in_memory(
    pdf_engine: &PdfEngine,
    pdf_path: &Path,
    password: Option<String>,
    mode: CompressionMode,
) -> Result<(Vec<u8>, CompressionAnalysisItem), SafeSaveError> {
    let never = CompressionCancelToken::never();
    compress_pdf_in_memory_cancellable(pdf_engine, pdf_path, password, mode, &never)
}

/// Same as `compress_pdf_in_memory`, checking `cancel` between pages, images, and tiers
/// so superseded or aborted compression jobs release CPU and memory promptly.
pub fn compress_pdf_in_memory_cancellable(
    pdf_engine: &PdfEngine,
    pdf_path: &Path,
    password: Option<String>,
    mode: CompressionMode,
    cancel: &CompressionCancelToken,
) -> Result<(Vec<u8>, CompressionAnalysisItem), SafeSaveError> {
    cancel.check()?;
    if !pdf_path.is_file() {
        return Err(SafeSaveError::io_error(format!(
            "Source PDF does not exist: {:?}",
            pdf_path
        )));
    }

    let raw_disk_bytes = fs::read(pdf_path)
        .map_err(|e| SafeSaveError::io_error(format!("Failed reading PDF {:?}: {e}", pdf_path)))?;
    cancel.check()?;
    let original_bytes_len = raw_disk_bytes.len() as u64;

    let norm_path = normalize_path_str(pdf_path);
    let file_name = pdf_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| norm_path.clone());

    let zero_pwd = zeroize_optional_password(password);
    let raw_lo_doc = LoDocument::load_mem(&raw_disk_bytes).ok();
    let was_encrypted = zero_pwd.is_some()
        || raw_lo_doc
            .as_ref()
            .map(|d| d.is_encrypted())
            .unwrap_or(false);

    // Load in PDFium to verify/decrypt, count pages, and measure rendered image bounds in inches
    let (page_count, normalized_pdfium_bytes, display_inches_map) = pdf_engine
        .with_pdfium(|pdfium| {
            if cancel.is_cancelled() {
                return Err("CANCELLED".to_string());
            }
            let pwd_ref = zero_pwd.as_ref().map(|z| z.as_str());
            let mut doc = match pdfium.load_pdf_from_byte_slice(&raw_disk_bytes, pwd_ref) {
                Ok(d) => d,
                Err(PdfiumError::PdfiumLibraryInternalError(
                    PdfiumInternalError::PasswordError,
                )) => {
                    return Err("PASSWORD_REQUIRED".to_string());
                }
                Err(e) => return Err(format!("Unable to open PDF: {e}")),
            };

            let pages_len = u32::from(doc.pages().len());
            let inches_map = collect_max_image_display_inches(&doc, cancel)?;
            if cancel.is_cancelled() {
                return Err("CANCELLED".to_string());
            }
            let norm_bytes = if was_encrypted {
                let mut clean_doc = pdfium
                    .create_new_pdf()
                    .map_err(|e| format!("Failed creating unlocked working PDF: {e}"))?;
                clean_doc
                    .pages_mut()
                    .append(&mut doc)
                    .map_err(|e| format!("Failed importing unlocked pages: {e}"))?;
                clean_doc
                    .save_to_bytes()
                    .map_err(|e| format!("Failed normalizing unlocked PDF structure: {e}"))?
            } else {
                doc.save_to_bytes()
                    .map_err(|e| format!("Failed normalizing PDF structure: {e}"))?
            };

            Ok((pages_len, norm_bytes, inches_map))
        })
        .map_err(|msg| {
            if msg == "CANCELLED" {
                SafeSaveError::cancelled()
            } else if msg == "PASSWORD_REQUIRED" {
                SafeSaveError::io_error(format!(
                    "'{file_name}' is password-protected. Unlock it before compressing."
                ))
            } else {
                SafeSaveError::io_error(msg)
            }
        })?;

    cancel.check()?;
    if page_count == 0 {
        return Err(SafeSaveError::verify_failed("PDF contains 0 pages."));
    }

    // Parse base LoDocument: reuse parsed raw_disk_bytes when unencrypted,
    // falling back to PDFium's normalized bytes (required for encrypted or damaged-xref files).
    cancel.check()?;
    let base_lo_doc = if !was_encrypted {
        if let Some(doc) = raw_lo_doc {
            doc
        } else {
            LoDocument::load_mem(&normalized_pdfium_bytes).map_err(|e| {
                SafeSaveError::io_error(format!("Failed parsing PDF object structure: {e}"))
            })?
        }
    } else {
        LoDocument::load_mem(&normalized_pdfium_bytes).map_err(|e| {
            SafeSaveError::io_error(format!("Failed parsing PDF object structure: {e}"))
        })?
    };

    // Pre-decode all eligible raster Image XObjects ONCE so multi-tier `< 2 MB` search is fast.
    let decoded_images = decode_eligible_pdf_images(&base_lo_doc, &display_inches_map, cancel)?;

    let target_ceiling = match mode {
        CompressionMode::TargetMaxMb { max_mb } => Some(portal_target_ceiling_bytes(max_mb)),
        _ => None,
    };

    let tiers_to_try: Vec<CompressionTier> = match mode {
        CompressionMode::TargetMaxMb { .. } => vec![
            CompressionTier {
                downsample_above_dpi: 210.0,
                target_dpi: 190.0,
                jpeg_quality: 82,
                strip_bloat_metadata: true,
            },
            CompressionTier {
                downsample_above_dpi: 175.0,
                target_dpi: 160.0,
                jpeg_quality: 74,
                strip_bloat_metadata: true,
            },
            CompressionTier {
                downsample_above_dpi: 150.0,
                target_dpi: 140.0,
                jpeg_quality: 66,
                strip_bloat_metadata: true,
            },
            CompressionTier {
                downsample_above_dpi: 125.0,
                target_dpi: 115.0,
                jpeg_quality: 58,
                strip_bloat_metadata: true,
            },
            CompressionTier {
                downsample_above_dpi: 105.0,
                target_dpi: 96.0,
                jpeg_quality: 50,
                strip_bloat_metadata: true,
            },
            CompressionTier {
                downsample_above_dpi: 90.0,
                target_dpi: 82.0,
                jpeg_quality: 42,
                strip_bloat_metadata: true,
            },
            CompressionTier {
                downsample_above_dpi: 78.0,
                target_dpi: 72.0,
                jpeg_quality: 36,
                strip_bloat_metadata: true,
            },
        ],
        preset => vec![CompressionTier::from_preset(preset)],
    };

    // Baseline fallback bytes (if encrypted, we use normalized unlocked bytes; otherwise exact raw_disk_bytes)
    let baseline_bytes = if was_encrypted {
        crate::pdf::common::replace_pdfium_branding_in_bytes(&normalized_pdfium_bytes)
            .unwrap_or(normalized_pdfium_bytes)
    } else {
        raw_disk_bytes
    };
    let baseline_limit = baseline_bytes.len() as u64;

    let mut best_valid_candidate: Option<Vec<u8>> = None;

    // If TargetMaxMb is requested and the original file is ALREADY under the ceiling,
    // run just one gentle HighQuality/lossless pass so we don't degrade quality unnecessarily!
    let effective_tiers: &[CompressionTier] =
        if let Some(ceiling) = target_ceiling {
            if original_bytes_len <= ceiling {
                &tiers_to_try[..1]
            } else {
                &tiers_to_try
            }
        } else {
            &tiers_to_try
        };

    for tier in effective_tiers {
        cancel.check()?;
        if let Some(candidate) = run_single_compression_tier(
            &base_lo_doc,
            &decoded_images,
            *tier,
            pdf_engine,
            page_count,
            cancel,
        )? {
            let cand_len = candidate.len() as u64;
            let is_smaller_than_best = best_valid_candidate
                .as_ref()
                .map(|b| cand_len < b.len() as u64)
                .unwrap_or(cand_len < baseline_limit);

            if is_smaller_than_best {
                best_valid_candidate = Some(candidate);
            }

            if let Some(ceiling) = target_ceiling {
                if cand_len <= ceiling {
                    // Highest visual quality tier satisfying `< target_mb` found!
                    break;
                }
            }
        }
    }

    cancel.check()?;

    let (final_bytes, already_optimal) = match best_valid_candidate {
        Some(cand) if (cand.len() as u64) < baseline_limit => (cand, false),
        _ => (baseline_bytes, true),
    };

    let compressed_len = final_bytes.len() as u64;
    let saved_bytes = original_bytes_len.saturating_sub(compressed_len);
    let saved_percent = if original_bytes_len > 0 && compressed_len < original_bytes_len {
        ((saved_bytes as f64 / original_bytes_len as f64) * 100.0) as f32
    } else {
        0.0
    };

    let reached_target = target_ceiling
        .map(|ceil| compressed_len <= ceil)
        .unwrap_or(true);

    let analysis = CompressionAnalysisItem {
        preview_id: String::new(),
        source_path: norm_path,
        file_name,
        page_count,
        original_bytes: original_bytes_len,
        compressed_bytes: compressed_len,
        saved_bytes,
        saved_percent,
        already_optimal,
        target_ceiling_bytes: target_ceiling,
        reached_target,
        is_encrypted: was_encrypted,
    };

    Ok((final_bytes, analysis))
}

/// Renders a single page from an in-memory compressed PDF byte buffer to PNG for Before/After comparison.
pub fn render_in_memory_pdf_page_png(
    pdf_engine: &PdfEngine,
    pdf_bytes: &[u8],
    page_index: u32,
    target_width_px: u32,
) -> Result<Vec<u8>, String> {
    let clamped_width = target_width_px.clamp(120, 3840);
    let (rgba, w, h) = pdf_engine.with_pdfium(|pdfium| {
        let doc = pdfium
            .load_pdf_from_byte_slice(pdf_bytes, None)
            .map_err(|e| format!("Failed loading compressed preview PDF: {e}"))?;
        let idx_u16 = u16::try_from(page_index)
            .map_err(|_| format!("Page index {page_index} out of bounds."))?;
        let page = doc
            .pages()
            .get(idx_u16)
            .map_err(|e| format!("Failed loading page {}: {e}", page_index + 1))?;

        let config = PdfRenderConfig::new()
            .set_target_width(clamped_width as i32)
            .set_maximum_height(6000)
            .render_form_data(true)
            .render_annotations(true)
            .use_lcd_text_rendering(false)
            .set_reverse_byte_order(true);

        let bitmap = page
            .render_with_config(&config)
            .map_err(|e| format!("Failed rendering compressed page: {e}"))?;

        let w = bitmap.width() as u32;
        let h = bitmap.height() as u32;
        Ok((bitmap.as_rgba_bytes(), w, h))
    })?;

    encode_rgba_to_png_fast(&rgba, w, h)
}

/// Commits a previously analyzed compressed buffer (or compresses fresh) safely to disk.
pub fn save_compressed_output(
    pdf_engine: &PdfEngine,
    compressed_bytes: &[u8],
    expected_pages: u32,
    save_mode: SaveMode,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    commit_pdf_bytes_safely(compressed_bytes, expected_pages, save_mode, pdf_engine)
}

/// Saves a batch of compressed buffers into `output_dir` using collision-free `<stem>_compressed.pdf` names.
pub fn save_compressed_batch_to_dir(
    pdf_engine: &PdfEngine,
    items: &[(String, u32, Arc<Vec<u8>>)],
    output_dir: &Path,
) -> Result<Vec<SafeSaveOutcome>, SafeSaveError> {
    if !output_dir.is_dir() {
        return Err(SafeSaveError::io_error(
            "Selected destination folder does not exist.",
        ));
    }

    let mut outcomes = Vec::with_capacity(items.len());
    for (source_path, page_count, bytes) in items {
        let stem = Path::new(source_path)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "document".to_string());
        let anchor = output_dir.join(format!("{stem}.pdf"));
        let target = suggest_non_colliding_copy_path(&anchor, "_compressed");

        let outcome = commit_pdf_bytes_safely(
            bytes,
            *page_count,
            SaveMode::SaveAsCopy {
                destination_path: target,
            },
            pdf_engine,
        )?;
        outcomes.push(outcome);
    }
    Ok(outcomes)
}

// --- Internal PDF Image Inspection, Re-encoding & Stream Optimization ---

fn collect_max_image_display_inches(
    doc: &PdfDocument<'_>,
    cancel: &CompressionCancelToken,
) -> Result<HashMap<(u32, u32), (f32, f32)>, String> {
    let mut map: HashMap<(u32, u32), (f32, f32)> = HashMap::new();

    for page in doc.pages().iter() {
        if cancel.is_cancelled() {
            return Err("CANCELLED".to_string());
        }
        for obj in page.objects().iter() {
            visit_page_object_for_images(&obj, &mut map, 0);
        }
    }
    Ok(map)
}

fn visit_page_object_for_images(
    obj: &PdfPageObject<'_>,
    map: &mut HashMap<(u32, u32), (f32, f32)>,
    depth: usize,
) {
    if depth > 8 {
        return;
    }
    if let Some(img) = obj.as_image_object() {
        if let (Ok(px_w), Ok(px_h), Ok(bounds)) = (img.width(), img.height(), obj.bounds()) {
            let w_in = (bounds.width().value.abs() / 72.0).max(0.05);
            let h_in = (bounds.height().value.abs() / 72.0).max(0.05);
            if px_w > 0 && px_h > 0 {
                let entry = map.entry((px_w as u32, px_h as u32)).or_insert((w_in, h_in));
                entry.0 = entry.0.max(w_in);
                entry.1 = entry.1.max(h_in);
            }
        }
    } else if let Some(form) = obj.as_x_object_form_object() {
        for child in form.iter() {
            visit_page_object_for_images(&child, map, depth + 1);
        }
    }
}

fn decode_eligible_pdf_images(
    doc: &LoDocument,
    display_inches_map: &HashMap<(u32, u32), (f32, f32)>,
    cancel: &CompressionCancelToken,
) -> Result<Vec<DecodedImageCandidate>, SafeSaveError> {
    // First pass: find all `/SMask` object references so alpha masks stay lossless Flate!
    let mut base_to_smask: HashMap<ObjectId, ObjectId> = HashMap::new();
    let mut all_smask_ids: HashSet<ObjectId> = HashSet::new();

    for (&id, obj) in &doc.objects {
        cancel.check()?;
        let Ok(stream) = obj.as_stream() else {
            continue;
        };
        if stream.dict.get(b"Subtype").and_then(Object::as_name_str).ok() != Some("Image") {
            continue;
        }
        if let Ok(smask_ref) = stream.dict.get(b"SMask").and_then(Object::as_reference) {
            base_to_smask.insert(id, smask_ref);
            all_smask_ids.insert(smask_ref);
        }
    }

    let mut out = Vec::new();

    for (&obj_id, obj) in &doc.objects {
        cancel.check()?;
        let Ok(stream) = obj.as_stream() else {
            continue;
        };
        if stream.dict.get(b"Subtype").and_then(Object::as_name_str).ok() != Some("Image") {
            continue;
        }

        // Skip tiny streams (< 4 KB) — recompressing tiny icons saves negligible bytes
        if stream.content.len() < 4096 {
            continue;
        }

        // Skip stencil masks, explicit chroma/stencil `/Mask`, or custom `/Decode` remappings
        if stream
            .dict
            .get(b"ImageMask")
            .and_then(Object::as_bool)
            .unwrap_or(false)
        {
            continue;
        }
        if stream.dict.has(b"Mask") || stream.dict.has(b"Decode") {
            continue;
        }

        let Ok(width_i64) = stream.dict.get(b"Width").and_then(Object::as_i64) else {
            continue;
        };
        let Ok(height_i64) = stream.dict.get(b"Height").and_then(Object::as_i64) else {
            continue;
        };
        if width_i64 < 16 || height_i64 < 16 {
            continue;
        }
        let px_w = width_i64 as u32;
        let px_h = height_i64 as u32;

        let bpc = stream
            .dict
            .get(b"BitsPerComponent")
            .and_then(Object::as_i64)
            .unwrap_or(8);
        if bpc != 8 {
            continue;
        }

        let Some(channels) = resolve_supported_color_channels(doc, &stream.dict) else {
            continue;
        };

        let filters = stream.filters().unwrap_or_default();
        if filters.len() > 1 {
            continue;
        }
        let filter_name = filters.first().map(String::as_str);

        let decoded_img: Option<DynamicImage> = match filter_name {
            Some("DCTDecode") => {
                image::load_from_memory_with_format(&stream.content, ImageFormat::Jpeg).ok()
            }
            Some("FlateDecode") if channels == 1 || channels == 3 => {
                decode_flate_image_pixels(&stream.content, stream.dict.get(b"DecodeParms").ok(), doc, px_w, px_h, channels)
            }
            None if channels == 1 || channels == 3 => {
                wrap_raw_pixels(&stream.content, px_w, px_h, channels)
            }
            _ => None,
        };

        let Some(image) = decoded_img else {
            continue;
        };

        let (disp_w_in, disp_h_in) = display_inches_map
            .get(&(px_w, px_h))
            .copied()
            .unwrap_or_else(|| estimate_fallback_inches(px_w, px_h));

        out.push(DecodedImageCandidate {
            obj_id,
            orig_width: px_w,
            orig_height: px_h,
            orig_stream_len: stream.content.len(),
            is_grayscale: channels == 1,
            is_smask: all_smask_ids.contains(&obj_id),
            linked_smask_id: base_to_smask.get(&obj_id).copied(),
            display_w_inches: disp_w_in,
            display_h_inches: disp_h_in,
            image,
        });
    }

    Ok(out)
}

fn resolve_supported_color_channels(doc: &LoDocument, dict: &Dictionary) -> Option<usize> {
    let Ok(cs_obj) = dict.get(b"ColorSpace") else {
        return None;
    };
    let resolved = doc.dereference(cs_obj).map(|(_, o)| o).unwrap_or(cs_obj);

    match resolved {
        Object::Name(name) => match name.as_slice() {
            b"DeviceGray" | b"CalGray" => Some(1),
            b"DeviceRGB" | b"CalRGB" => Some(3),
            // Skip DeviceCMYK and 4-channel ICCBased to prevent CMYK->RGB color inversion
            _ => None,
        },
        Object::Array(arr) if !arr.is_empty() => {
            let kind = arr[0].as_name().ok()?;
            match kind {
                b"CalGray" => Some(1),
                b"CalRGB" => Some(3),
                b"ICCBased" if arr.len() >= 2 => {
                    let (_, icc_obj) = doc.dereference(&arr[1]).ok()?;
                    let icc_stream = icc_obj.as_stream().ok()?;
                    let n = icc_stream.dict.get(b"N").and_then(Object::as_i64).ok()?;
                    match n {
                        1 => Some(1),
                        3 => Some(3),
                        _ => None,
                    }
                }
                _ => None,
            }
        }
        _ => None,
    }
}

fn decode_flate_image_pixels(
    compressed: &[u8],
    decode_parms_obj: Option<&Object>,
    doc: &LoDocument,
    px_w: u32,
    px_h: u32,
    channels: usize,
) -> Option<DynamicImage> {
    let mut inflated = Vec::with_capacity((px_w * px_h) as usize * channels);
    let mut zlib = ZlibDecoder::new(compressed);
    zlib.read_to_end(&mut inflated).ok()?;

    let parms_dict = decode_parms_obj.and_then(|o| {
        doc.dereference(o)
            .ok()
            .and_then(|(_, deref)| deref.as_dict().ok())
    });

    let raw_pixels = if let Some(pdict) = parms_dict {
        let predictor = pdict.get(b"Predictor").and_then(Object::as_i64).unwrap_or(1);
        if (10..=15).contains(&predictor) {
            let cols = pdict
                .get(b"Columns")
                .and_then(Object::as_i64)
                .map(|c| c.max(1) as usize)
                .unwrap_or(px_w as usize);
            let colors = pdict
                .get(b"Colors")
                .and_then(Object::as_i64)
                .map(|c| c.max(1) as usize)
                .unwrap_or(channels);
            lopdf::filters::png::decode_frame(&inflated, colors, cols).ok()?
        } else if predictor == 1 {
            inflated
        } else {
            // TIFF Predictor 2 — leave untouched rather than risking misdecoding
            return None;
        }
    } else {
        inflated
    };

    wrap_raw_pixels(&raw_pixels, px_w, px_h, channels)
}

fn wrap_raw_pixels(raw: &[u8], px_w: u32, px_h: u32, channels: usize) -> Option<DynamicImage> {
    let expected = (px_w as usize).checked_mul(px_h as usize)?.checked_mul(channels)?;
    if raw.len() != expected {
        return None;
    }
    match channels {
        1 => GrayImage::from_raw(px_w, px_h, raw.to_vec()).map(DynamicImage::ImageLuma8),
        3 => RgbImage::from_raw(px_w, px_h, raw.to_vec()).map(DynamicImage::ImageRgb8),
        _ => None,
    }
}

fn estimate_fallback_inches(px_w: u32, px_h: u32) -> (f32, f32) {
    if px_w >= 800 || px_h >= 800 {
        // Assume roughly full A4 content area scaled to aspect ratio
        if px_w >= px_h {
            let w_in = 10.5f32;
            let h_in = (w_in * (px_h as f32 / px_w as f32)).max(0.5);
            (w_in, h_in)
        } else {
            let h_in = 10.5f32;
            let w_in = (h_in * (px_w as f32 / px_h as f32)).max(0.5);
            (w_in, h_in)
        }
    } else {
        // Small graphic/logo without detected bounds: assume 144 DPI so small icons aren't blurred
        (
            (px_w as f32 / 144.0).max(0.1),
            (px_h as f32 / 144.0).max(0.1),
        )
    }
}

fn run_single_compression_tier(
    base_doc: &LoDocument,
    decoded_images: &[DecodedImageCandidate],
    tier: CompressionTier,
    pdf_engine: &PdfEngine,
    expected_pages: u32,
    cancel: &CompressionCancelToken,
) -> Result<Option<Vec<u8>>, SafeSaveError> {
    cancel.check()?;
    let mut doc = base_doc.clone();

    // Track target dimensions chosen for base images that own an `/SMask`
    let mut smask_target_dims: HashMap<ObjectId, (u32, u32)> = HashMap::new();

    // Re-encode non-SMask base images
    for cand in decoded_images.iter().filter(|c| !c.is_smask) {
        cancel.check()?;
        let (target_w, target_h) = compute_downsampled_dims(cand, tier);

        let resized_cow = if target_w < cand.orig_width || target_h < cand.orig_height {
            Some(resize_dynamic_image(&cand.image, target_w, target_h, cand.is_grayscale))
        } else {
            None
        };
        let active_img = resized_cow.as_ref().unwrap_or(&cand.image);

        // Encode as JPEG (and for small images < 450px, also test lossless Flate in case flat UI art is smaller!)
        let jpeg_res = encode_jpeg_bytes(active_img, cand.is_grayscale, tier.jpeg_quality);
        let flate_res = if target_w <= 450 && target_h <= 450 {
            encode_flate_image_bytes(active_img, cand.is_grayscale)
        } else {
            None
        };

        let chosen: Option<(&'static str, Vec<u8>)> = match (jpeg_res, flate_res) {
            (Some(j), Some(f)) => {
                if f.len() <= j.len() {
                    Some(("FlateDecode", f))
                } else {
                    Some(("DCTDecode", j))
                }
            }
            (Some(j), None) => Some(("DCTDecode", j)),
            (None, Some(f)) => Some(("FlateDecode", f)),
            (None, None) => None,
        };

        if let Some((filter_name, encoded_bytes)) = chosen {
            // Strict per-image size win guard: NEVER replace an image stream if larger!
            if encoded_bytes.len() + 24 < cand.orig_stream_len {
                if let Some(smask_id) = cand.linked_smask_id {
                    smask_target_dims.insert(smask_id, (target_w, target_h));
                }
                if let Ok(Object::Stream(ref mut stream)) = doc.get_object_mut(cand.obj_id) {
                    stream.dict.set("Width", target_w as i64);
                    stream.dict.set("Height", target_h as i64);
                    stream.dict.set("BitsPerComponent", 8i64);
                    stream.dict.set(
                        "ColorSpace",
                        Object::Name(
                            if cand.is_grayscale {
                                b"DeviceGray".to_vec()
                            } else {
                                b"DeviceRGB".to_vec()
                            },
                        ),
                    );
                    stream.dict.remove(b"DecodeParms");
                    stream.dict.set("Filter", Object::Name(filter_name.as_bytes().to_vec()));
                    stream.set_content(encoded_bytes);
                }
            }
        }
    }

    // Re-encode `/SMask` soft-mask alpha images losslessly with `FlateDecode`
    for cand in decoded_images.iter().filter(|c| c.is_smask) {
        cancel.check()?;
        let (target_w, target_h) = smask_target_dims
            .get(&cand.obj_id)
            .copied()
            .unwrap_or_else(|| compute_downsampled_dims(cand, tier));

        let resized_cow = if target_w < cand.orig_width || target_h < cand.orig_height {
            Some(resize_dynamic_image(&cand.image, target_w, target_h, true))
        } else {
            None
        };
        let active_img = resized_cow.as_ref().unwrap_or(&cand.image);

        if let Some(flate_bytes) = encode_flate_image_bytes(active_img, true) {
            if flate_bytes.len() + 16 < cand.orig_stream_len {
                if let Ok(Object::Stream(ref mut stream)) = doc.get_object_mut(cand.obj_id) {
                    stream.dict.set("Width", target_w as i64);
                    stream.dict.set("Height", target_h as i64);
                    stream.dict.set("BitsPerComponent", 8i64);
                    stream
                        .dict
                        .set("ColorSpace", Object::Name(b"DeviceGray".to_vec()));
                    stream.dict.remove(b"DecodeParms");
                    stream
                        .dict
                        .set("Filter", Object::Name(b"FlateDecode".to_vec()));
                    stream.set_content(flate_bytes);
                }
            }
        }
    }

    // Strip optional metadata, deduplicate identical streams, and compress uncompressed streams
    cancel.check()?;
    optimize_pdf_structure(&mut doc, tier.strip_bloat_metadata, cancel)?;

    // Serialize using classic CrossReferenceTable for maximum reader compatibility
    normalize_lopdf_for_save(&mut doc);

    cancel.check()?;
    let mut out_bytes = Vec::new();
    if doc.save_to(&mut out_bytes).is_err() {
        return Ok(None);
    }

    cancel.check()?;
    // Verify with PDFium that the candidate parses cleanly and preserves exact page count!
    let valid = pdf_engine
        .with_pdfium(|pdfium| {
            if cancel.is_cancelled() {
                return Err("CANCELLED".to_string());
            }
            let ver_doc = pdfium
                .load_pdf_from_byte_slice(&out_bytes, None)
                .map_err(|e| e.to_string())?;
            Ok(u32::from(ver_doc.pages().len()) == expected_pages)
        });

    match valid {
        Ok(true) => Ok(Some(out_bytes)),
        Err(ref msg) if msg == "CANCELLED" => Err(SafeSaveError::cancelled()),
        _ => Ok(None),
    }
}

fn compute_downsampled_dims(cand: &DecodedImageCandidate, tier: CompressionTier) -> (u32, u32) {
    let dpi_x = cand.orig_width as f32 / cand.display_w_inches.max(0.05);
    let dpi_y = cand.orig_height as f32 / cand.display_h_inches.max(0.05);
    let eff_dpi = dpi_x.max(dpi_y);

    if eff_dpi <= tier.downsample_above_dpi {
        return (cand.orig_width, cand.orig_height);
    }

    let scale = (tier.target_dpi / eff_dpi).clamp(0.05, 1.0);
    let new_w = ((cand.orig_width as f32 * scale).round() as u32).clamp(16, cand.orig_width);
    let new_h = ((cand.orig_height as f32 * scale).round() as u32).clamp(16, cand.orig_height);
    (new_w, new_h)
}

fn resize_dynamic_image(
    img: &DynamicImage,
    target_w: u32,
    target_h: u32,
    grayscale: bool,
) -> DynamicImage {
    if grayscale {
        let gray = img.to_luma8();
        DynamicImage::ImageLuma8(imageops::resize(
            &gray,
            target_w,
            target_h,
            ResizeFilter::Lanczos3,
        ))
    } else {
        let rgb = img.to_rgb8();
        DynamicImage::ImageRgb8(imageops::resize(
            &rgb,
            target_w,
            target_h,
            ResizeFilter::Lanczos3,
        ))
    }
}

fn encode_jpeg_bytes(img: &DynamicImage, grayscale: bool, quality: u8) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    let mut enc = JpegEncoder::new_with_quality(&mut buf, quality);
    if grayscale {
        let luma = img.to_luma8();
        enc.encode(luma.as_raw(), luma.width(), luma.height(), ColorType::L8.into())
            .ok()?;
    } else {
        let rgb = img.to_rgb8();
        enc.encode(rgb.as_raw(), rgb.width(), rgb.height(), ColorType::Rgb8.into())
            .ok()?;
    }
    Some(buf)
}

fn encode_flate_image_bytes(img: &DynamicImage, grayscale: bool) -> Option<Vec<u8>> {
    let raw: Vec<u8> = if grayscale {
        img.to_luma8().into_raw()
    } else {
        img.to_rgb8().into_raw()
    };
    let mut enc = ZlibEncoder::new(Vec::with_capacity(raw.len() / 2), Compression::best());
    enc.write_all(&raw).ok()?;
    enc.finish().ok()
}

fn optimize_pdf_structure(
    doc: &mut LoDocument,
    strip_bloat_metadata: bool,
    cancel: &CompressionCancelToken,
) -> Result<(), SafeSaveError> {
    cancel.check()?;
    if strip_bloat_metadata {
        // Strip bloated XMP edit-history `/Metadata` & private `/PieceInfo` on Catalog and Pages
        if let Ok(cat) = doc.catalog_mut() {
            cat.remove(b"Metadata");
            cat.remove(b"PieceInfo");
        }
        let page_ids: Vec<ObjectId> = doc.get_pages().into_values().collect();
        for pid in page_ids {
            // Preserve LocalPDF's own `/PieceInfo /LocalPDF` entry so compressed files remain re-editable
            let preserved_localpdf = doc
                .get_object(pid)
                .and_then(Object::as_dict)
                .ok()
                .and_then(|d| d.get(b"PieceInfo").ok())
                .and_then(|pi| doc.dereference(pi).ok().and_then(|(_, o)| o.as_dict().ok()))
                .and_then(|pi_dict| pi_dict.get(b"LocalPDF").ok().cloned());

            if let Ok(pdict) = doc.get_object_mut(pid).and_then(Object::as_dict_mut) {
                pdict.remove(b"Thumb");
                pdict.remove(b"Metadata");
                if let Some(localpdf_val) = preserved_localpdf {
                    let mut kept = lopdf::Dictionary::new();
                    kept.set("LocalPDF", localpdf_val);
                    pdict.set("PieceInfo", Object::Dictionary(kept));
                } else {
                    pdict.remove(b"PieceInfo");
                }
            }
        }
    }

    cancel.check()?;
    // Compress any uncompressed non-font streams using Zlib/Flate best compression
    doc.compress();

    cancel.check()?;
    // Deduplicate byte-identical stream objects (e.g. repeated company logo across 25 pages)
    deduplicate_identical_streams(doc, cancel)?;

    cancel.check()?;
    crate::pdf::common::replace_pdfium_info_branding(doc);

    cancel.check()?;
    // Prune all unreferenced objects (including stripped `/Thumb`, `/Metadata`, and deduplicated streams)
    doc.prune_objects();
    Ok(())
}

fn deduplicate_identical_streams(
    doc: &mut LoDocument,
    cancel: &CompressionCancelToken,
) -> Result<(), SafeSaveError> {
    let mut canonical_by_hash: HashMap<[u8; 32], ObjectId> = HashMap::new();
    let mut remap: HashMap<ObjectId, ObjectId> = HashMap::new();

    for (&obj_id, obj) in &doc.objects {
        cancel.check()?;
        let Ok(stream) = obj.as_stream() else {
            continue;
        };
        if stream.content.len() < 512 {
            continue;
        }
        let mut hasher = Sha256::new();
        let sorted_entries: BTreeMap<&[u8], &Object> = stream
            .dict
            .iter()
            .map(|(k, v)| (k.as_slice(), v))
            .collect();
        for (k, v) in sorted_entries {
            hasher.update(k);
            hasher.update(b"=");
            hasher.update(format!("{v:?}").as_bytes());
            hasher.update(b";");
        }
        hasher.update(&stream.content);
        let digest: [u8; 32] = hasher.finalize().into();

        if let Some(&first_id) = canonical_by_hash.get(&digest) {
            if first_id != obj_id {
                remap.insert(obj_id, first_id);
            }
        } else {
            canonical_by_hash.insert(digest, obj_id);
        }
    }

    if remap.is_empty() {
        return Ok(());
    }

    for obj in doc.objects.values_mut() {
        rewrite_object_refs(obj, &remap);
    }
    rewrite_dict_refs(&mut doc.trailer, &remap);
    Ok(())
}

fn rewrite_object_refs(obj: &mut Object, remap: &HashMap<ObjectId, ObjectId>) {
    match obj {
        Object::Reference(ref mut id) => {
            if let Some(&replacement) = remap.get(id) {
                *id = replacement;
            }
        }
        Object::Array(ref mut arr) => {
            for item in arr {
                rewrite_object_refs(item, remap);
            }
        }
        Object::Dictionary(ref mut dict) => {
            rewrite_dict_refs(dict, remap);
        }
        Object::Stream(ref mut stream) => {
            rewrite_dict_refs(&mut stream.dict, remap);
        }
        _ => {}
    }
}

fn rewrite_dict_refs(dict: &mut Dictionary, remap: &HashMap<ObjectId, ObjectId>) {
    for (_, val) in dict.iter_mut() {
        rewrite_object_refs(val, remap);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::{dictionary, Stream};

    /// Generates a noisy pseudo-photo RGB buffer (e.g. simulating a 300+ DPI camera scan)
    /// and embeds it onto an A4 PDF page alongside crisp vector text!
    fn create_high_dpi_photo_and_text_pdf(
        engine: &PdfEngine,
        path: &Path,
        img_w: u32,
        img_h: u32,
    ) -> u64 {
        // 1. Build base 1-page A4 PDF with vector text in PDFium
        let base_bytes = engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                let mut page = doc
                    .pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| e.to_string())?;
                let font = doc.fonts_mut().helvetica();
                let mut txt = PdfPageTextObject::new(
                    &doc,
                    "Portal Submission Vector Text 2026",
                    font,
                    PdfPoints::new(16.0),
                )
                .map_err(|e| e.to_string())?;
                txt.translate(PdfPoints::new(50.0), PdfPoints::new(780.0))
                    .map_err(|e| e.to_string())?;
                page.objects_mut()
                    .add_text_object(txt)
                    .map_err(|e| e.to_string())?;
                doc.save_to_bytes().map_err(|e| e.to_string())
            })
            .expect("create base text pdf");

        // 2. Synthesize a realistic high-resolution uncompressed/Flate RGB photo (~3.5+ MB)
        //    using deterministic LCG texture + smooth gradients so it behaves like a real scan
        let mut raw_rgb = Vec::with_capacity((img_w * img_h * 3) as usize);
        let mut seed: u32 = 0x9E37_79B9;
        for y in 0..img_h {
            for x in 0..img_w {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let noise = ((seed >> 24) & 0x3F) as u8;
                let r = (((x * 200) / img_w) as u8).saturating_add(noise);
                let g = (((y * 200) / img_h) as u8).saturating_add(noise / 2);
                let b = 140u8.saturating_add(noise / 3);
                raw_rgb.push(r);
                raw_rgb.push(g);
                raw_rgb.push(b);
            }
        }

        // Encode initial high-quality Q97 JPEG (~2.5–3.5 MB at 2200x2800)
        let mut big_jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut big_jpeg, 97)
            .encode(&raw_rgb, img_w, img_h, ColorType::Rgb8.into())
            .expect("encode q97 jpeg");

        let mut doc = LoDocument::load_mem(&base_bytes).expect("load lopdf");
        let page_id = *doc.get_pages().get(&1).expect("page 1");

        let img_stream = Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => img_w as i64,
                "Height" => img_h as i64,
                "ColorSpace" => "DeviceRGB",
                "BitsPerComponent" => 8i64,
                "Filter" => "DCTDecode",
            },
            big_jpeg,
        );

        doc.insert_image(page_id, img_stream, (36.0, 36.0), (520.0, 700.0))
            .expect("insert image onto page");
        doc.save(path).expect("save fat pdf");
        fs::metadata(path).unwrap().len()
    }

    #[test]
    fn compresses_oversized_pdf_under_2mb_portal_limit_while_keeping_vector_text_searchable() {
        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");
        let fat_pdf = tmp.path().join("portal_application.pdf");

        let orig_size = create_high_dpi_photo_and_text_pdf(&engine, &fat_pdf, 2400, 3000);
        // Confirm initial scan PDF is > 2,000,000 bytes (> 2 MB)
        assert!(
            orig_size > 2_100_000,
            "Expected test PDF > 2.1 MB, got {orig_size} bytes"
        );

        let (compressed_bytes, analysis) = compress_pdf_in_memory(
            &engine,
            &fat_pdf,
            None,
            CompressionMode::TargetMaxMb { max_mb: 2.0 },
        )
        .expect("compress under 2MB");

        assert!(analysis.reached_target);
        assert!(
            analysis.compressed_bytes <= 1_980_000,
            "Expected <= 1,980,000 bytes portal ceiling, got {}",
            analysis.compressed_bytes
        );
        assert!(analysis.saved_percent > 35.0);

        // Save safely and prove vector text remained 100% intact & searchable (NOT rasterized!)
        let saved_copy = tmp.path().join("portal_application_compressed.pdf");
        let save_out = save_compressed_output(
            &engine,
            &compressed_bytes,
            analysis.page_count,
            SaveMode::SaveAsCopy {
                destination_path: saved_copy.clone(),
            },
        )
        .expect("commit compressed pdf");
        assert_eq!(save_out.page_count, 1);

        let search_hits = engine
            .search_in_document(&saved_copy, "Portal Submission Vector Text", None)
            .expect("search vector text");
        assert_eq!(
            search_hits.len(),
            1,
            "Vector text must remain sharp and searchable after compression!"
        );
    }

    #[test]
    fn never_bloats_tiny_already_optimal_text_only_pdf() {
        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");
        let tiny_pdf = tmp.path().join("tiny_text.pdf");

        engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                doc.pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| e.to_string())?;
                doc.save_to_file(&tiny_pdf).map_err(|e| e.to_string())
            })
            .expect("tiny pdf");

        let orig_len = fs::metadata(&tiny_pdf).unwrap().len();
        let (out_bytes, analysis) =
            compress_pdf_in_memory(&engine, &tiny_pdf, None, CompressionMode::Balanced)
                .expect("compress tiny");

        assert!(
            (out_bytes.len() as u64) <= orig_len,
            "Compressed output ({}) must NEVER exceed original size ({})",
            out_bytes.len(),
            orig_len
        );
        assert_eq!(analysis.compressed_bytes, out_bytes.len() as u64);
    }

    #[test]
    fn preserves_smask_transparency_and_deduplicates_identical_flate_streams() {
        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");
        let pdf_path = tmp.path().join("smask_and_dups.pdf");

        let base = engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                for label in ["Header Page 1", "Header Page 2"] {
                    let mut page = doc
                        .pages_mut()
                        .create_page_at_end(PdfPagePaperSize::a4())
                        .map_err(|e| e.to_string())?;
                    let font = doc.fonts_mut().helvetica();
                    let txt = PdfPageTextObject::new(&doc, label, font, PdfPoints::new(12.0))
                        .map_err(|e| e.to_string())?;
                    page.objects_mut()
                        .add_text_object(txt)
                        .map_err(|e| e.to_string())?;
                }
                doc.save_to_bytes().map_err(|e| e.to_string())
            })
            .expect("base 2p");

        let mut doc = LoDocument::load_mem(&base).expect("load lopdf");
        let pages = doc.get_pages();
        let p1 = *pages.get(&1).unwrap();
        let p2 = *pages.get(&2).unwrap();

        // Build an 800x800 RGB logo + matching 800x800 DeviceGray /SMask, embedded DUPLICATED on both pages!
        let w = 800u32;
        let h = 800u32;
        let mut rgb_raw = Vec::with_capacity((w * h * 3) as usize);
        let mut alpha_raw = Vec::with_capacity((w * h) as usize);
        for i in 0..(w * h) {
            rgb_raw.push((i % 251) as u8);
            rgb_raw.push(((i / 7) % 251) as u8);
            rgb_raw.push(180);
            alpha_raw.push(if i % 2 == 0 { 255 } else { 0 });
        }

        let smask_id = doc.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => w as i64,
                "Height" => h as i64,
                "ColorSpace" => "DeviceGray",
                "BitsPerComponent" => 8i64,
            },
            alpha_raw,
        )));

        let make_img_stream = || {
            Stream::new(
                dictionary! {
                    "Type" => "XObject",
                    "Subtype" => "Image",
                    "Width" => w as i64,
                    "Height" => h as i64,
                    "ColorSpace" => "DeviceRGB",
                    "BitsPerComponent" => 8i64,
                    "SMask" => smask_id,
                },
                rgb_raw.clone(),
            )
        };

        doc.insert_image(p1, make_img_stream(), (50.0, 400.0), (144.0, 144.0))
            .expect("img p1");
        doc.insert_image(p2, make_img_stream(), (50.0, 400.0), (144.0, 144.0))
            .expect("img p2");
        doc.save(&pdf_path).expect("save smask pdf");

        let (out_bytes, analysis) =
            compress_pdf_in_memory(&engine, &pdf_path, None, CompressionMode::Balanced)
                .expect("compress smask pdf");
        assert!(!analysis.already_optimal);
        assert!(analysis.saved_percent > 70.0);

        // Verify `/SMask` stayed lossless `FlateDecode` (never converted to lossy DCTDecode!)
        let out_doc = LoDocument::load_mem(&out_bytes).expect("parse out");
        let mut found_smask = false;
        for obj in out_doc.objects.values() {
            if let Ok(stream) = obj.as_stream() {
                if let Ok(sm_ref) = stream.dict.get(b"SMask").and_then(Object::as_reference) {
                    let sm_stream = out_doc.get_object(sm_ref).unwrap().as_stream().unwrap();
                    assert_eq!(sm_stream.filter().unwrap(), "FlateDecode");
                    found_smask = true;
                }
            }
        }
        assert!(found_smask, "Expected /SMask reference to remain intact");
    }

    #[test]
    fn cancels_compression_immediately_when_token_is_superseded() {
        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");
        let pdf_path = tmp.path().join("cancel_me.pdf");

        engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                doc.pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| e.to_string())?;
                doc.save_to_file(&pdf_path).map_err(|e| e.to_string())
            })
            .expect("create pdf");

        let controller = CompressionCancelController::new();
        let token_one = controller.begin_job();
        assert!(!token_one.is_cancelled());

        // Starting a second job or explicitly cancelling invalidates the first token
        let token_two = controller.begin_job();
        assert!(token_one.is_cancelled());
        assert!(!token_two.is_cancelled());

        let err = compress_pdf_in_memory_cancellable(
            &engine,
            &pdf_path,
            None,
            CompressionMode::Balanced,
            &token_one,
        )
        .expect_err("expected cancelled error");
        assert_eq!(err.code, "CANCELLED");

        controller.cancel_active();
        assert!(token_two.is_cancelled());
    }

    #[test]
    fn skips_cmyk_reencoding_and_preserves_localpdf_piece_info() {
        let engine = PdfEngine::discover(None, None);
        let raw_bytes = engine
            .with_pdfium(|pdfium| {
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                doc.pages_mut()
                    .create_page_at_end(PdfPagePaperSize::a4())
                    .map_err(|e| e.to_string())?;
                doc.save_to_bytes().map_err(|e| e.to_string())
            })
            .expect("pdf bytes");

        let mut doc = LoDocument::load_mem(&raw_bytes).expect("load");
        // Verify DeviceCMYK is not marked re-encodable as RGB
        assert_eq!(
            resolve_supported_color_channels(
                &doc,
                &lopdf::dictionary! { "ColorSpace" => "DeviceCMYK" }
            ),
            None
        );
        assert_eq!(
            resolve_supported_color_channels(
                &doc,
                &lopdf::dictionary! { "ColorSpace" => "DeviceRGB" }
            ),
            Some(3)
        );

        // Attach both LocalPDF and third-party PieceInfo entries on page 1
        let page_id = *doc.get_pages().values().next().unwrap();
        let localpdf_stream = doc.add_object(Object::Stream(lopdf::Stream::new(
            lopdf::dictionary! {},
            b"{}".to_vec(),
        )));
        let third_party_stream = doc.add_object(Object::Stream(lopdf::Stream::new(
            lopdf::dictionary! {},
            b"bloat".to_vec(),
        )));
        let mut pi = lopdf::Dictionary::new();
        pi.set(
            "LocalPDF",
            Object::Dictionary(lopdf::dictionary! { "Private" => localpdf_stream }),
        );
        pi.set(
            "ThirdPartyApp",
            Object::Dictionary(lopdf::dictionary! { "Private" => third_party_stream }),
        );
        doc.get_object_mut(page_id)
            .unwrap()
            .as_dict_mut()
            .unwrap()
            .set("PieceInfo", Object::Dictionary(pi));

        let controller = CompressionCancelController::new();
        let token = controller.begin_job();
        optimize_pdf_structure(&mut doc, true, &token).expect("optimize");

        let page_dict = doc.get_object(page_id).unwrap().as_dict().unwrap();
        let pi_after = page_dict.get(b"PieceInfo").unwrap().as_dict().unwrap();
        assert!(pi_after.has(b"LocalPDF"), "LocalPDF PieceInfo must survive compression");
        assert!(
            !pi_after.has(b"ThirdPartyApp"),
            "Third-party PieceInfo bloat should be stripped"
        );
    }

    #[test]
    fn compression_preview_cache_evicts_oldest_when_byte_cap_exceeded() {
        let cache = CompressionPreviewCache::with_limits(16, 1024 * 1024);
        let id1 = cache.insert(CachedCompressionEntry {
            source_path: "a.pdf".to_string(),
            page_count: 1,
            compressed_bytes: Arc::new(vec![1u8; 600 * 1024]),
        });
        let id2 = cache.insert(CachedCompressionEntry {
            source_path: "b.pdf".to_string(),
            page_count: 2,
            compressed_bytes: Arc::new(vec![2u8; 600 * 1024]),
        });
        // Inserting id2 pushed total > 1 MB, so id1 must have been evicted
        assert!(cache.get_bytes(&id1).is_none());
        assert!(cache.get_bytes(&id2).is_some());

        cache.clear();
        assert!(cache.get_bytes(&id2).is_none());
    }
}
