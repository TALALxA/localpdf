//! Local visual e-signature storage and paper-background transparency cleaning.

use crate::pdf::editor::base64::encode_base64;
use crate::pdf::editor::{atomic_write_file, unix_now_secs};
use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder, Rgba, RgbaImage};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSignatureMeta {
    pub id: String,
    pub label: String,
    pub created_at_unix: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSignatureItem {
    pub id: String,
    pub label: String,
    pub created_at_unix: i64,
    /// Raw PNG bytes encoded as `data:image/png;base64,...` for instant offline rendering
    pub png_data_url: String,
}

pub fn list_saved_signatures(signatures_dir: &Path) -> Result<Vec<SavedSignatureItem>, String> {
    let manifest_path = signatures_dir.join("manifest.json");
    if !manifest_path.is_file() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|e| format!("Failed reading signatures manifest: {e}"))?;
    let metas: Vec<SavedSignatureMeta> = serde_json::from_str(&raw).unwrap_or_default();

    let mut out = Vec::new();
    for m in metas {
        let png_path = signatures_dir.join(format!("{}.png", m.id));
        if let Ok(bytes) = fs::read(&png_path) {
            out.push(SavedSignatureItem {
                id: m.id,
                label: m.label,
                created_at_unix: m.created_at_unix,
                png_data_url: format!("data:image/png;base64,{}", encode_base64(&bytes)),
            });
        }
    }
    Ok(out)
}

pub fn save_signature_png(
    signatures_dir: &Path,
    label: &str,
    png_bytes: &[u8],
) -> Result<SavedSignatureItem, String> {
    fs::create_dir_all(signatures_dir)
        .map_err(|e| format!("Failed creating signatures folder: {e}"))?;

    // Tightly crop transparent borders for crisp placement
    let img = image::load_from_memory(png_bytes)
        .map_err(|e| format!("Invalid signature PNG data: {e}"))?
        .to_rgba8();
    let cropped_png = crop_and_encode_rgba_png(&img)?;

    let id = format!("sig_{}", Uuid::new_v4().simple());
    let png_path = signatures_dir.join(format!("{id}.png"));
    atomic_write_file(&png_path, &cropped_png)
        .map_err(|e| format!("Failed saving signature PNG: {e}"))?;

    let manifest_path = signatures_dir.join("manifest.json");
    let mut metas: Vec<SavedSignatureMeta> = if manifest_path.is_file() {
        fs::read_to_string(&manifest_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    let now = unix_now_secs();
    let clean_label = if label.trim().is_empty() {
        "Signature".to_string()
    } else {
        label.trim().to_string()
    };

    metas.insert(
        0,
        SavedSignatureMeta {
            id: id.clone(),
            label: clean_label.clone(),
            created_at_unix: now,
        },
    );

    // Cap at 10 saved local signatures to keep picker clean
    while metas.len() > 10 {
        if let Some(removed) = metas.pop() {
            let _ = fs::remove_file(signatures_dir.join(format!("{}.png", removed.id)));
        }
    }

    let json = serde_json::to_string_pretty(&metas)
        .map_err(|e| format!("Serialize manifest failed: {e}"))?;
    atomic_write_file(&manifest_path, json.as_bytes())
        .map_err(|e| format!("Write manifest failed: {e}"))?;

    Ok(SavedSignatureItem {
        id,
        label: clean_label,
        created_at_unix: now,
        png_data_url: format!("data:image/png;base64,{}", encode_base64(&cropped_png)),
    })
}

pub fn rename_saved_signature(
    signatures_dir: &Path,
    id: &str,
    new_label: &str,
) -> Result<String, String> {
    let trimmed = new_label.trim();
    let clean = if trimmed.is_empty() {
        "Signature".to_string()
    } else {
        trimmed.chars().take(60).collect()
    };
    let manifest_path = signatures_dir.join("manifest.json");
    if !manifest_path.is_file() {
        return Err("Signatures manifest not found.".to_string());
    }
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|e| format!("Failed reading signatures manifest: {e}"))?;
    let mut metas: Vec<SavedSignatureMeta> = serde_json::from_str(&raw).unwrap_or_default();
    let Some(entry) = metas.iter_mut().find(|m| m.id == id) else {
        return Err("Saved signature not found.".to_string());
    };
    entry.label = clean.clone();
    let json = serde_json::to_string_pretty(&metas)
        .map_err(|e| format!("Serialize manifest failed: {e}"))?;
    atomic_write_file(&manifest_path, json.as_bytes())
        .map_err(|e| format!("Write manifest failed: {e}"))?;
    Ok(clean)
}

pub fn delete_saved_signature(signatures_dir: &Path, id: &str) -> Result<(), String> {
    let manifest_path = signatures_dir.join("manifest.json");
    if manifest_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&manifest_path) {
            let mut metas: Vec<SavedSignatureMeta> = serde_json::from_str(&raw).unwrap_or_default();
            metas.retain(|m| m.id != id);
            if let Ok(json) = serde_json::to_string_pretty(&metas) {
                let _ = atomic_write_file(&manifest_path, json.as_bytes());
            }
        }
    }
    let _ = fs::remove_file(signatures_dir.join(format!("{id}.png")));
    Ok(())
}

/// Loads an uploaded photo/scan of a handwritten signature on paper, strips the
/// white/light paper background into clean anti-aliased alpha transparency,
/// tightly crops empty borders, and returns clean PNG bytes.
pub fn clean_uploaded_signature_image_file(image_path: &Path) -> Result<Vec<u8>, String> {
    let raw = fs::read(image_path)
        .map_err(|e| format!("Failed reading signature image {:?}: {e}", image_path))?;
    clean_signature_image_bytes(&raw)
}

pub fn clean_signature_image_bytes(raw_bytes: &[u8]) -> Result<Vec<u8>, String> {
    let decoded = image::load_from_memory(raw_bytes)
        .map_err(|e| format!("Unsupported signature image format: {e}"))?;
    let mut rgba = decoded.to_rgba8();
    let (w, h) = rgba.dimensions();
    if w == 0 || h == 0 {
        return Err("Signature image has empty dimensions.".to_string());
    }

    // Check if image ALREADY has a genuine transparent background
    let total_px = (w as usize) * (h as usize);
    let transparent_px = rgba.pixels().filter(|p| p.0[3] < 128).count();
    let already_transparent = (transparent_px * 100) / total_px.max(1) >= 15;

    if !already_transparent {
        // Measure median border paper luminance
        let mut border_lums: Vec<u8> = Vec::with_capacity(((w + h) * 2) as usize);
        for x in 0..w {
            border_lums.push(pixel_luminance(rgba.get_pixel(x, 0)));
            border_lums.push(pixel_luminance(rgba.get_pixel(x, h - 1)));
        }
        for y in 0..h {
            border_lums.push(pixel_luminance(rgba.get_pixel(0, y)));
            border_lums.push(pixel_luminance(rgba.get_pixel(w - 1, y)));
        }
        border_lums.sort_unstable();
        let paper_lum = border_lums
            .get(border_lums.len() / 2)
            .copied()
            .unwrap_or(240) as f32;

        let high_cut = (paper_lum * 0.88).max(150.0);
        let low_cut = (high_cut - 48.0).max(85.0);

        for px in rgba.pixels_mut() {
            let lum = pixel_luminance(px) as f32;
            if lum >= high_cut {
                px.0[3] = 0;
            } else if lum <= low_cut {
                px.0[3] = 255;
            } else {
                let ratio = (high_cut - lum) / (high_cut - low_cut).max(1.0);
                px.0[3] = (ratio.clamp(0.0, 1.0) * 255.0).round() as u8;
            }
        }
    }

    crop_and_encode_rgba_png(&rgba)
}

fn pixel_luminance(p: &Rgba<u8>) -> u8 {
    let r = p.0[0] as u32;
    let g = p.0[1] as u32;
    let b = p.0[2] as u32;
    ((r * 299 + g * 587 + b * 114) / 1000) as u8
}

fn crop_and_encode_rgba_png(rgba: &RgbaImage) -> Result<Vec<u8>, String> {
    let (w, h) = rgba.dimensions();
    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0u32;
    let mut max_y = 0u32;

    for (x, y, p) in rgba.enumerate_pixels() {
        if p.0[3] > 16 {
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x);
            max_y = max_y.max(y);
        }
    }

    let cropped: RgbaImage = if min_x <= max_x && min_y <= max_y {
        let pad = 6u32;
        let x0 = min_x.saturating_sub(pad);
        let y0 = min_y.saturating_sub(pad);
        let x1 = (max_x + pad).min(w - 1);
        let y1 = (max_y + pad).min(h - 1);
        image::imageops::crop_imm(rgba, x0, y0, x1 - x0 + 1, y1 - y0 + 1).to_image()
    } else {
        rgba.clone()
    };

    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(
            cropped.as_raw(),
            cropped.width(),
            cropped.height(),
            ColorType::Rgba8.into(),
        )
        .map_err(|e| format!("PNG encode failed: {e}"))?;
    Ok(out)
}
