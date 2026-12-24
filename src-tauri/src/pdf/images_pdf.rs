use crate::fs_safe::transaction::{
    commit_pdf_bytes_safely, suggest_non_colliding_dir_path, SafeSaveError, SafeSaveOutcome,
    SaveMode,
};
use crate::pdf::common::{
    encode_rgba_to_png_fast, friendly_pdfium_error, normalize_lopdf_for_save,
    zeroize_optional_password,
};
use crate::pdf::engine::PdfEngine;
use crate::pdf::merge_split::parse_page_ranges;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use image::metadata::Orientation;
use image::{ColorType, DynamicImage, GenericImageView, ImageDecoder, ImageFormat, ImageReader};
use lopdf::{dictionary, Document as LoDocument, Object, Stream};
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageToPdfItem {
    pub path: String,
    #[serde(default)]
    pub rotation_degrees: i32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImagesToPdfRequest {
    pub items: Vec<ImageToPdfItem>,
    /// `"fit"` | `"a4"` | `"letter"`
    pub page_size: String,
    /// `"auto"` | `"portrait"` | `"landscape"`
    pub orientation: String,
    /// Margin in PDF points (0.0, 24.0, 48.0, etc.)
    pub margin_pts: f32,
    pub destination_path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPdfImagesRequest {
    pub source_path: String,
    pub password: Option<String>,
    /// Optional 1-based range expression (e.g. `"1-3, 5"`). Empty/None exports all pages.
    pub page_range: Option<String>,
    /// `"png"` | `"jpg"` | `"webp"`
    pub format: String,
    /// Target DPI (`150` or `300`, clamped to `72..=300`)
    pub dpi: u32,
    pub output_dir: String,
    pub use_subfolder: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPdfImagesResult {
    pub output_dir: String,
    pub exported_paths: Vec<String>,
    pub page_count: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportImagesProgressPayload {
    pub current_page: u32,
    pub total_pages: u32,
}

enum PreparedImagePayload {
    JpegDirect {
        bytes: Vec<u8>,
        width: u32,
        height: u32,
        is_gray: bool,
    },
    FlateRgb {
        rgb_compressed: Vec<u8>,
        alpha_compressed: Option<Vec<u8>>,
        width: u32,
        height: u32,
    },
}

fn prepare_image_for_pdf(path: &Path, extra_rotation_deg: i32) -> Result<PreparedImagePayload, String> {
    let raw = fs::read(path)
        .map_err(|e| format!("Failed to read image '{}': {e}", path.display()))?;
    let format = image::guess_format(&raw)
        .or_else(|_| ImageFormat::from_path(path))
        .map_err(|_| format!("Unsupported or unreadable image format: '{}'", path.display()))?;

    let extra_rot = ((extra_rotation_deg % 360) + 360) % 360;

    // Inspect EXIF orientation and color type without full decode first to enable lossless JPEG passthrough.
    let mut reader = ImageReader::with_format(Cursor::new(&raw), format);
    reader.no_limits();
    let mut decoder = reader
        .into_decoder()
        .map_err(|e| format!("Failed to decode image header '{}': {e}", path.display()))?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let color_type = decoder.color_type();
    let (raw_w, raw_h) = decoder.dimensions();

    if format == ImageFormat::Jpeg
        && orientation == Orientation::NoTransforms
        && extra_rot == 0
        && matches!(color_type, ColorType::Rgb8 | ColorType::L8)
        && raw_w > 0
        && raw_h > 0
    {
        drop(decoder);
        return Ok(PreparedImagePayload::JpegDirect {
            bytes: raw,
            width: raw_w,
            height: raw_h,
            is_gray: color_type == ColorType::L8,
        });
    }

    let mut img = DynamicImage::from_decoder(decoder)
        .map_err(|e| format!("Failed to decode image '{}': {e}", path.display()))?;
    img.apply_orientation(orientation);
    img = match extra_rot {
        90 => img.rotate90(),
        180 => img.rotate180(),
        270 => img.rotate270(),
        _ => img,
    };

    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return Err(format!("Image '{}' has zero dimensions.", path.display()));
    }

    // Re-encode rotated JPEGs back to compact high-quality JPEG.
    if format == ImageFormat::Jpeg && !img.color().has_alpha() {
        let rgb = img.to_rgb8();
        let mut jpeg_buf = Vec::new();
        let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg_buf, 92);
        enc.encode(&rgb, w, h, image::ExtendedColorType::Rgb8)
            .map_err(|e| format!("Failed to encode rotated JPEG: {e}"))?;
        return Ok(PreparedImagePayload::JpegDirect {
            bytes: jpeg_buf,
            width: w,
            height: h,
            is_gray: false,
        });
    }

    let rgba = img.to_rgba8();
    let pixels = rgba.as_raw();
    let mut has_transparency = false;
    let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
    let mut alpha = Vec::with_capacity((w as usize) * (h as usize));

    for chunk in pixels.chunks_exact(4) {
        rgb.push(chunk[0]);
        rgb.push(chunk[1]);
        rgb.push(chunk[2]);
        alpha.push(chunk[3]);
        if chunk[3] < 255 {
            has_transparency = true;
        }
    }

    let rgb_compressed = zlib_compress(&rgb)?;
    let alpha_compressed = if has_transparency {
        Some(zlib_compress(&alpha)?)
    } else {
        None
    };

    Ok(PreparedImagePayload::FlateRgb {
        rgb_compressed,
        alpha_compressed,
        width: w,
        height: h,
    })
}

fn zlib_compress(data: &[u8]) -> Result<Vec<u8>, String> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    encoder
        .write_all(data)
        .map_err(|e| format!("Flate compression failed: {e}"))?;
    encoder
        .finish()
        .map_err(|e| format!("Flate finish failed: {e}"))
}

fn resolve_page_box(
    page_size: &str,
    orientation: &str,
    margin_pts: f32,
    img_w: u32,
    img_h: u32,
) -> (f32, f32) {
    let margin = margin_pts.clamp(0.0, 144.0);
    if page_size.eq_ignore_ascii_case("fit") {
        let w = (img_w as f32 * 72.0 / 96.0).max(72.0) + margin * 2.0;
        let h = (img_h as f32 * 72.0 / 96.0).max(72.0) + margin * 2.0;
        return (w, h);
    }

    let (base_w, base_h) = if page_size.eq_ignore_ascii_case("letter") {
        (612.0_f32, 792.0_f32)
    } else {
        (595.28_f32, 841.89_f32) // A4 default
    };

    match orientation.to_ascii_lowercase().as_str() {
        "landscape" => (base_h, base_w),
        "portrait" => (base_w, base_h),
        _ => {
            if img_w > img_h {
                (base_h, base_w)
            } else {
                (base_w, base_h)
            }
        }
    }
}

/// Converts an ordered list of JPG, PNG, and WebP images into a verified PDF file.
/// Unrotated RGB/Grayscale JPEGs are embedded losslessly via `/DCTDecode` passthrough;
/// transparent PNG/WebP images preserve alpha via `/SMask`.
pub fn execute_images_to_pdf(
    pdf_engine: &PdfEngine,
    req: &ImagesToPdfRequest,
) -> Result<SafeSaveOutcome, SafeSaveError> {
    if req.items.is_empty() {
        return Err(SafeSaveError::verify_failed(
            "Add at least one image to create a PDF.",
        ));
    }

    let mut doc = LoDocument::with_version("1.7");
    let pages_id = doc.new_object_id();
    let mut page_kids: Vec<Object> = Vec::with_capacity(req.items.len());
    let margin = req.margin_pts.clamp(0.0, 144.0);

    for item in &req.items {
        let payload = prepare_image_for_pdf(Path::new(&item.path), item.rotation_degrees)
            .map_err(SafeSaveError::io_error)?;

        let (img_w, img_h, xobj_id) = match payload {
            PreparedImagePayload::JpegDirect {
                bytes,
                width,
                height,
                is_gray,
            } => {
                let cs = if is_gray { "DeviceGray" } else { "DeviceRGB" };
                let stream = Stream::new(
                    dictionary! {
                        "Type" => "XObject",
                        "Subtype" => "Image",
                        "Width" => width as i64,
                        "Height" => height as i64,
                        "ColorSpace" => cs,
                        "BitsPerComponent" => 8,
                        "Filter" => "DCTDecode",
                        "Length" => bytes.len() as i64,
                    },
                    bytes,
                );
                let id = doc.add_object(stream);
                (width, height, id)
            }
            PreparedImagePayload::FlateRgb {
                rgb_compressed,
                alpha_compressed,
                width,
                height,
            } => {
                let smask_id = alpha_compressed.map(|alpha_bytes| {
                    doc.add_object(Stream::new(
                        dictionary! {
                            "Type" => "XObject",
                            "Subtype" => "Image",
                            "Width" => width as i64,
                            "Height" => height as i64,
                            "ColorSpace" => "DeviceGray",
                            "BitsPerComponent" => 8,
                            "Filter" => "FlateDecode",
                            "Length" => alpha_bytes.len() as i64,
                        },
                        alpha_bytes,
                    ))
                });

                let mut dict = dictionary! {
                    "Type" => "XObject",
                    "Subtype" => "Image",
                    "Width" => width as i64,
                    "Height" => height as i64,
                    "ColorSpace" => "DeviceRGB",
                    "BitsPerComponent" => 8,
                    "Filter" => "FlateDecode",
                    "Length" => rgb_compressed.len() as i64,
                };
                if let Some(sid) = smask_id {
                    dict.set("SMask", Object::Reference(sid));
                }
                let id = doc.add_object(Stream::new(dict, rgb_compressed));
                (width, height, id)
            }
        };

        let (page_w, page_h) = resolve_page_box(
            &req.page_size,
            &req.orientation,
            margin,
            img_w,
            img_h,
        );
        let avail_w = (page_w - margin * 2.0).max(16.0);
        let avail_h = (page_h - margin * 2.0).max(16.0);
        let scale = (avail_w / img_w as f32).min(avail_h / img_h as f32);
        let draw_w = img_w as f32 * scale;
        let draw_h = img_h as f32 * scale;
        let x = (page_w - draw_w) * 0.5;
        let y = (page_h - draw_h) * 0.5;

        let content_ops = format!("q {draw_w:.3} 0 0 {draw_h:.3} {x:.3} {y:.3} cm /Im0 Do Q\n");
        let content_id = doc.add_object(Stream::new(dictionary! {}, content_ops.into_bytes()));

        let resources = dictionary! {
            "XObject" => dictionary! {
                "Im0" => Object::Reference(xobj_id),
            },
        };

        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![
                Object::Real(0.0),
                Object::Real(0.0),
                Object::Real(page_w),
                Object::Real(page_h),
            ],
            "Resources" => resources,
            "Contents" => Object::Reference(content_id),
        });
        page_kids.push(Object::Reference(page_id));
    }

    let page_count = page_kids.len() as u32;
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => page_kids,
            "Count" => page_count as i64,
        }),
    );

    let info_id = doc.add_object(dictionary! {
        "Creator" => Object::String(b"LocalPDF".to_vec(), lopdf::StringFormat::Literal),
        "Producer" => Object::String(b"LocalPDF".to_vec(), lopdf::StringFormat::Literal),
    });
    doc.trailer.set("Info", Object::Reference(info_id));

    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => Object::Reference(pages_id),
    });
    doc.trailer.set("Root", Object::Reference(catalog_id));

    normalize_lopdf_for_save(&mut doc);
    let mut pdf_bytes = Vec::new();
    doc.save_to(&mut pdf_bytes)
        .map_err(|e| SafeSaveError::io_error(format!("Failed to serialize PDF: {e}")))?;

    commit_pdf_bytes_safely(
        &pdf_bytes,
        page_count,
        SaveMode::SaveAsCopy {
            destination_path: PathBuf::from(&req.destination_path),
        },
        pdf_engine,
    )
}

/// Renders selected pages of a PDF to PNG, JPG, or WebP images at the requested DPI.
pub fn execute_export_pdf_to_images<F>(
    pdf_engine: &PdfEngine,
    req: &ExportPdfImagesRequest,
    mut on_progress: F,
) -> Result<ExportPdfImagesResult, String>
where
    F: FnMut(ExportImagesProgressPayload),
{
    let source_path = Path::new(&req.source_path);
    if !source_path.is_file() {
        return Err("Source PDF file does not exist.".to_string());
    }

    let fmt_lower = req.format.trim().to_ascii_lowercase();
    let (ext, img_fmt) = match fmt_lower.as_str() {
        "png" => ("png", ImageFormat::Png),
        "jpg" | "jpeg" => ("jpg", ImageFormat::Jpeg),
        "webp" => ("webp", ImageFormat::WebP),
        other => return Err(format!("Unsupported image format '{other}'.")),
    };

    let dpi = req.dpi.clamp(72, 300) as f32;
    let zeroizing_pwd = zeroize_optional_password(req.password.clone());

    let page_dims: Vec<(f32, f32)> = pdf_engine.with_pdfium(|pdfium| {
        let pwd_ref = zeroizing_pwd.as_ref().map(|z| z.as_str());
        let doc = pdfium
            .load_pdf_from_file(source_path, pwd_ref)
            .map_err(|e| friendly_pdfium_error(&e))?;
        Ok(doc
            .pages()
            .iter()
            .map(|p| (p.width().value.max(1.0), p.height().value.max(1.0)))
            .collect())
    })?;

    let total_doc_pages = page_dims.len() as u32;
    if total_doc_pages == 0 {
        return Err("Source PDF has no pages to export.".to_string());
    }

    let selected_0based: Vec<u32> = match req.page_range.as_deref().map(str::trim) {
        Some(expr) if !expr.is_empty() => {
            let ranges = parse_page_ranges(expr, total_doc_pages)?;
            let mut ordered = BTreeSet::new();
            for (start, end) in ranges {
                for p in start..=end {
                    ordered.insert(p - 1);
                }
            }
            ordered.into_iter().collect()
        }
        _ => (0..total_doc_pages).collect(),
    };

    if selected_0based.is_empty() {
        return Err("No pages selected for export.".to_string());
    }

    let stem = source_path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("document");

    let base_dir = PathBuf::from(&req.output_dir);
    let final_dir = if req.use_subfolder {
        suggest_non_colliding_dir_path(&base_dir, &format!("{stem}_images"))
    } else {
        base_dir
    };
    fs::create_dir_all(&final_dir)
        .map_err(|e| format!("Failed to create output folder '{}': {e}", final_dir.display()))?;

    let pad_width = total_doc_pages.to_string().len().max(3);
    let total_export = selected_0based.len() as u32;
    let mut exported_paths = Vec::with_capacity(selected_0based.len());

    for (step, &page_index) in selected_0based.iter().enumerate() {
        on_progress(ExportImagesProgressPayload {
            current_page: step as u32 + 1,
            total_pages: total_export,
        });

        let (page_w_pts, _) = page_dims[page_index as usize];
        let target_width_px = ((page_w_pts / 72.0) * dpi).round().clamp(150.0, 4800.0) as i32;

        // Rasterize inside PDFium, then encode image off-lock.
        let (rgba, w, h) = pdf_engine.with_pdfium(|pdfium| {
            let pwd_ref = zeroizing_pwd.as_ref().map(|z| z.as_str());
            let doc = pdfium
                .load_pdf_from_file(source_path, pwd_ref)
                .map_err(|e| friendly_pdfium_error(&e))?;
            let idx_u16 = u16::try_from(page_index)
                .map_err(|_| format!("Page index {page_index} out of bounds."))?;
            let page = doc
                .pages()
                .get(idx_u16)
                .map_err(|e| format!("Failed to load page {}: {e}", page_index + 1))?;

            let config = PdfRenderConfig::new()
                .set_target_width(target_width_px)
                .set_maximum_height(6400)
                .render_form_data(true)
                .render_annotations(true)
                .set_reverse_byte_order(true);

            let bitmap = page
                .render_with_config(&config)
                .map_err(|e| format!("Failed to render page {}: {e}", page_index + 1))?;
            Ok((bitmap.as_rgba_bytes(), bitmap.width() as u32, bitmap.height() as u32))
        })?;

        let encoded = match img_fmt {
            ImageFormat::Png => encode_rgba_to_png_fast(&rgba, w, h)?,
            ImageFormat::Jpeg => {
                let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
                for px in rgba.chunks_exact(4) {
                    let a = px[3] as f32 / 255.0;
                    let inv = 1.0 - a;
                    rgb.push((px[0] as f32 * a + 255.0 * inv).round().clamp(0.0, 255.0) as u8);
                    rgb.push((px[1] as f32 * a + 255.0 * inv).round().clamp(0.0, 255.0) as u8);
                    rgb.push((px[2] as f32 * a + 255.0 * inv).round().clamp(0.0, 255.0) as u8);
                }
                let mut buf = Vec::new();
                let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, 90);
                enc.encode(&rgb, w, h, image::ExtendedColorType::Rgb8)
                    .map_err(|e| format!("Failed to encode JPEG for page {}: {e}", page_index + 1))?;
                buf
            }
            ImageFormat::WebP => {
                let Some(rgba_img) = image::RgbaImage::from_raw(w, h, rgba) else {
                    return Err(format!("Invalid RGBA buffer on page {}.", page_index + 1));
                };
                let mut buf = Cursor::new(Vec::new());
                DynamicImage::ImageRgba8(rgba_img)
                    .write_to(&mut buf, ImageFormat::WebP)
                    .map_err(|e| format!("Failed to encode WebP for page {}: {e}", page_index + 1))?;
                buf.into_inner()
            }
            _ => unreachable!(),
        };

        let out_path = suggest_non_colliding_image_path(
            &final_dir,
            &format!("{stem}_page_{:0width$}", page_index + 1, width = pad_width),
            ext,
        );
        atomic_write_image_bytes(&out_path, &encoded)?;
        exported_paths.push(out_path.to_string_lossy().into_owned());
    }

    Ok(ExportPdfImagesResult {
        output_dir: final_dir.to_string_lossy().into_owned(),
        exported_paths,
        page_count: total_export,
    })
}

/// Decodes an image file, applies EXIF orientation, and returns a compact PNG thumbnail
/// for the Images -> PDF reorder UI.
pub fn render_image_thumbnail_png(path: &Path, max_dim: u32) -> Result<Vec<u8>, String> {
    let raw = fs::read(path)
        .map_err(|e| format!("Failed to read image '{}': {e}", path.display()))?;
    let format = image::guess_format(&raw)
        .or_else(|_| ImageFormat::from_path(path))
        .map_err(|_| format!("Unsupported image '{}'", path.display()))?;
    let mut reader = ImageReader::with_format(Cursor::new(&raw), format);
    reader.no_limits();
    let mut decoder = reader
        .into_decoder()
        .map_err(|e| format!("Failed to decode image '{}': {e}", path.display()))?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(decoder)
        .map_err(|e| format!("Failed to decode image '{}': {e}", path.display()))?;
    img.apply_orientation(orientation);
    let max_d = max_dim.clamp(64, 600);
    let thumb = img.thumbnail(max_d, max_d).to_rgba8();
    encode_rgba_to_png_fast(thumb.as_raw(), thumb.width(), thumb.height())
}

fn suggest_non_colliding_image_path(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let first = dir.join(format!("{stem}.{ext}"));
    if !first.exists() {
        return first;
    }
    for n in 2..=9999 {
        let candidate = dir.join(format!("{stem} ({n}).{ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    dir.join(format!("{stem}_{}.{ext}", uuid::Uuid::new_v4().simple()))
}

fn atomic_write_image_bytes(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = dest
        .parent()
        .ok_or_else(|| "Invalid output image path.".to_string())?;
    let tmp = parent.join(format!(".localpdf_img_{}.tmp", uuid::Uuid::new_v4().simple()));
    {
        let mut f = File::create(&tmp).map_err(|e| format!("Failed to create temp image: {e}"))?;
        f.write_all(bytes)
            .map_err(|e| format!("Failed to write temp image: {e}"))?;
        f.sync_all()
            .map_err(|e| format!("Failed to sync temp image: {e}"))?;
    }
    if let Err(err) = fs::rename(&tmp, dest) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Failed to finalize image '{}': {err}", dest.display()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn images_to_pdf_embeds_jpeg_losslessly_and_png_with_smask_alpha() {
        let engine = PdfEngine::discover(None, None);
        let tmp = tempfile::tempdir().expect("tempdir");

        // 1. Create a JPEG image (should hit lossless DCTDecode passthrough)
        let jpg_path = tmp.path().join("photo.jpg");
        let rgb_img = image::RgbImage::from_fn(240, 160, |x, y| {
            image::Rgb([(x % 255) as u8, (y % 255) as u8, 120])
        });
        rgb_img.save(&jpg_path).expect("save jpg");
        let original_jpg_bytes = fs::read(&jpg_path).expect("read jpg");

        // 2. Create a transparent PNG (should embed /SMask)
        let png_path = tmp.path().join("badge.png");
        let rgba_img = image::RgbaImage::from_fn(120, 120, |x, _| {
            image::Rgba([20, 140, 220, if x < 60 { 0 } else { 255 }])
        });
        rgba_img.save(&png_path).expect("save png");

        let out_pdf = tmp.path().join("album.pdf");
        let outcome = execute_images_to_pdf(
            &engine,
            &ImagesToPdfRequest {
                items: vec![
                    ImageToPdfItem {
                        path: jpg_path.to_string_lossy().into_owned(),
                        rotation_degrees: 0,
                    },
                    ImageToPdfItem {
                        path: png_path.to_string_lossy().into_owned(),
                        rotation_degrees: 90,
                    },
                ],
                page_size: "a4".to_string(),
                orientation: "auto".to_string(),
                margin_pts: 24.0,
                destination_path: out_pdf.to_string_lossy().into_owned(),
            },
        )
        .expect("images to pdf");

        assert_eq!(outcome.page_count, 2);
        let doc = LoDocument::load(&out_pdf).expect("load output pdf");
        let mut found_verbatim_jpg = false;
        let mut found_smask = false;
        for obj in doc.objects.values() {
            if let Object::Stream(s) = obj {
                if s.content == original_jpg_bytes {
                    found_verbatim_jpg = true;
                }
                if s.dict.has(b"SMask") {
                    found_smask = true;
                }
            }
        }
        assert!(found_verbatim_jpg, "JPEG should pass through verbatim without re-encoding");
        assert!(found_smask, "Transparent PNG should embed an /SMask alpha stream");

        // 3. Export back to PNG, JPG, and WebP
        let out_dir = tmp.path().join("exports");
        let png_res = execute_export_pdf_to_images(
            &engine,
            &ExportPdfImagesRequest {
                source_path: out_pdf.to_string_lossy().into_owned(),
                password: None,
                page_range: Some("1".to_string()),
                format: "png".to_string(),
                dpi: 150,
                output_dir: out_dir.to_string_lossy().into_owned(),
                use_subfolder: true,
            },
            |_| {},
        )
        .expect("export png");
        assert_eq!(png_res.exported_paths.len(), 1);
        assert!(fs::read(&png_res.exported_paths[0])
            .expect("read png")
            .starts_with(b"\x89PNG"));

        let jpg_res = execute_export_pdf_to_images(
            &engine,
            &ExportPdfImagesRequest {
                source_path: out_pdf.to_string_lossy().into_owned(),
                password: None,
                page_range: Some("2".to_string()),
                format: "jpg".to_string(),
                dpi: 150,
                output_dir: out_dir.to_string_lossy().into_owned(),
                use_subfolder: false,
            },
            |_| {},
        )
        .expect("export jpg");
        assert_eq!(jpg_res.exported_paths.len(), 1);
        assert!(fs::read(&jpg_res.exported_paths[0])
            .expect("read jpg")
            .starts_with(&[0xFF, 0xD8, 0xFF]));

        let webp_res = execute_export_pdf_to_images(
            &engine,
            &ExportPdfImagesRequest {
                source_path: out_pdf.to_string_lossy().into_owned(),
                password: None,
                page_range: Some("1-2".to_string()),
                format: "webp".to_string(),
                dpi: 150,
                output_dir: out_dir.to_string_lossy().into_owned(),
                use_subfolder: false,
            },
            |_| {},
        )
        .expect("export webp");
        assert_eq!(webp_res.exported_paths.len(), 2);
        assert!(fs::read(&webp_res.exported_paths[0])
            .expect("read webp")
            .starts_with(b"RIFF"));
    }
}
