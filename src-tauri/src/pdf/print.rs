use crate::pdf::common::{friendly_pdfium_error, zeroize_optional_password};
use crate::pdf::engine::PdfEngine;
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintDocumentOutcome {
    pub printed_pages: u32,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintProgressPayload {
    pub current_page: u32,
    pub total_pages: u32,
}

/// Computes the centered, aspect-ratio-preserving destination rectangle `(x, y, w, h)`
/// inside a printer's printable area `(area_w, area_h)` for a bitmap of `(src_w, src_h)`.
pub fn compute_print_dest_rect(src_w: u32, src_h: u32, area_w: i32, area_h: i32) -> (i32, i32, i32, i32) {
    if src_w == 0 || src_h == 0 || area_w <= 0 || area_h <= 0 {
        return (0, 0, area_w.max(1), area_h.max(1));
    }
    let scale_x = area_w as f64 / src_w as f64;
    let scale_y = area_h as f64 / src_h as f64;
    let scale = scale_x.min(scale_y);
    let dst_w = ((src_w as f64 * scale).round() as i32).clamp(1, area_w);
    let dst_h = ((src_h as f64 * scale).round() as i32).clamp(1, area_h);
    let dst_x = (area_w - dst_w) / 2;
    let dst_y = (area_h - dst_h) / 2;
    (dst_x, dst_y, dst_w, dst_h)
}

/// Builds the exact 0-based page sequence to spool for a given 1-based inclusive range,
/// copy count, and collation mode.
pub fn expand_print_page_sequence(
    from_page_1based: u32,
    to_page_1based: u32,
    total_pages: u32,
    copies: u32,
    collate: bool,
) -> Vec<u32> {
    if total_pages == 0 {
        return Vec::new();
    }
    let start = from_page_1based.clamp(1, total_pages);
    let end = to_page_1based.clamp(start, total_pages);
    let copies = copies.max(1);
    let base: Vec<u32> = (start - 1..end).collect();
    let mut seq = Vec::with_capacity(base.len() * copies as usize);
    if collate {
        for _ in 0..copies {
            seq.extend_from_slice(&base);
        }
    } else {
        for page in base {
            for _ in 0..copies {
                seq.push(page);
            }
        }
    }
    seq
}

#[cfg(windows)]
pub fn print_pdf_with_dialog<F>(
    pdf_engine: &PdfEngine,
    pdf_path: &Path,
    password: Option<String>,
    owner_hwnd: isize,
    mut on_progress: F,
) -> Result<PrintDocumentOutcome, String>
where
    F: FnMut(PrintProgressPayload),
{
    use pdfium_render::prelude::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use windows_sys::Win32::Foundation::{GlobalFree, HWND};
    use windows_sys::Win32::Graphics::Gdi::{
        DeleteDC, GetDeviceCaps, StretchDIBits, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        DIB_RGB_COLORS, HDC, HORZRES, LOGPIXELSX, LOGPIXELSY, SRCCOPY, VERTRES,
    };
    use windows_sys::Win32::Storage::Xps::{AbortDoc, EndDoc, EndPage, StartDocW, StartPage, DOCINFOW};
    use windows_sys::Win32::UI::Controls::Dialogs::{
        CommDlgExtendedError, PrintDlgW, PD_ALLPAGES, PD_COLLATE, PD_NOSELECTION, PD_PAGENUMS,
        PD_RETURNDC, PD_USEDEVMODECOPIESANDCOLLATE, PRINTDLGW,
    };

    if !pdf_path.is_file() {
        return Err("PDF file does not exist on disk.".to_string());
    }

    let zeroizing_pwd = zeroize_optional_password(password);

    // Inspect page count up-front so PrintDlgW gets valid min/max bounds.
    let total_pages: u32 = pdf_engine.with_pdfium(|pdfium| {
        let pwd_ref = zeroizing_pwd.as_ref().map(|z| z.as_str());
        let doc = pdfium
            .load_pdf_from_file(pdf_path, pwd_ref)
            .map_err(|e| friendly_pdfium_error(&e))?;
        Ok(doc.pages().len() as u32)
    })?;

    if total_pages == 0 {
        return Err("This PDF has no printable pages.".to_string());
    }

    let max_u16 = total_pages.min(u16::MAX as u32) as u16;

    // RAII guard for Win32 HDC + dialog HGLOBAL handles.
    struct PrintDialogHandles {
        hdc: HDC,
        h_dev_mode: *mut core::ffi::c_void,
        h_dev_names: *mut core::ffi::c_void,
        doc_started: bool,
    }
    impl Drop for PrintDialogHandles {
        fn drop(&mut self) {
            unsafe {
                if self.doc_started && !self.hdc.is_null() {
                    AbortDoc(self.hdc);
                }
                if !self.hdc.is_null() {
                    DeleteDC(self.hdc);
                }
                if !self.h_dev_mode.is_null() {
                    GlobalFree(self.h_dev_mode);
                }
                if !self.h_dev_names.is_null() {
                    GlobalFree(self.h_dev_names);
                }
            }
        }
    }

    let mut pd: PRINTDLGW = unsafe { std::mem::zeroed() };
    pd.lStructSize = std::mem::size_of::<PRINTDLGW>() as u32;
    pd.hwndOwner = owner_hwnd as HWND;
    pd.Flags = PD_RETURNDC
        | PD_ALLPAGES
        | PD_NOSELECTION
        | PD_USEDEVMODECOPIESANDCOLLATE;
    pd.nFromPage = 1;
    pd.nToPage = max_u16;
    pd.nMinPage = 1;
    pd.nMaxPage = max_u16;
    pd.nCopies = 1;

    let ok = unsafe { PrintDlgW(&mut pd) };
    let mut handles = PrintDialogHandles {
        hdc: pd.hDC,
        h_dev_mode: pd.hDevMode,
        h_dev_names: pd.hDevNames,
        doc_started: false,
    };

    if ok == 0 {
        let err_code = unsafe { CommDlgExtendedError() };
        if err_code == 0 {
            return Ok(PrintDocumentOutcome {
                printed_pages: 0,
                cancelled: true,
            });
        }
        return Err(format!("Windows Print dialog failed (code 0x{err_code:04X})."));
    }

    if handles.hdc.is_null() {
        return Err("No printer device context was returned.".to_string());
    }

    let (from_p, to_p) = if (pd.Flags & PD_PAGENUMS) != 0 {
        (pd.nFromPage as u32, pd.nToPage as u32)
    } else {
        (1, total_pages)
    };
    // When PD_USEDEVMODECOPIESANDCOLLATE is set and the printer driver handles copies,
    // nCopies is returned as 1; otherwise the driver leaves nCopies > 1 for the app to spool.
    let app_copies = (pd.nCopies as u32).max(1);
    let collate = (pd.Flags & PD_COLLATE) != 0;
    let page_sequence = expand_print_page_sequence(from_p, to_p, total_pages, app_copies, collate);

    if page_sequence.is_empty() {
        return Ok(PrintDocumentOutcome {
            printed_pages: 0,
            cancelled: true,
        });
    }

    let doc_name_str = pdf_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("LocalPDF Document");
    let mut doc_name_wide: Vec<u16> = OsStr::new(doc_name_str)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let mut doc_info: DOCINFOW = unsafe { std::mem::zeroed() };
    doc_info.cbSize = std::mem::size_of::<DOCINFOW>() as i32;
    doc_info.lpszDocName = doc_name_wide.as_mut_ptr();

    let job_id = unsafe { StartDocW(handles.hdc, &doc_info) };
    if job_id <= 0 {
        return Err("Failed to start Windows print job.".to_string());
    }
    handles.doc_started = true;

    let area_w = unsafe { GetDeviceCaps(handles.hdc, HORZRES as i32) };
    let area_h = unsafe { GetDeviceCaps(handles.hdc, VERTRES as i32) };
    let dpi_x = unsafe { GetDeviceCaps(handles.hdc, LOGPIXELSX as i32) }.clamp(72, 300);
    let dpi_y = unsafe { GetDeviceCaps(handles.hdc, LOGPIXELSY as i32) }.clamp(72, 300);
    let print_dpi = dpi_x.max(dpi_y) as f32;

    let total_spool = page_sequence.len() as u32;

    for (step_idx, &page_index) in page_sequence.iter().enumerate() {
        on_progress(PrintProgressPayload {
            current_page: step_idx as u32 + 1,
            total_pages: total_spool,
        });

        let (bgra, bmp_w, bmp_h) = pdf_engine.with_pdfium(|pdfium| {
            let pwd_ref = zeroizing_pwd.as_ref().map(|z| z.as_str());
            let doc = pdfium
                .load_pdf_from_file(pdf_path, pwd_ref)
                .map_err(|e| friendly_pdfium_error(&e))?;
            let idx_u16 = u16::try_from(page_index)
                .map_err(|_| format!("Page index {page_index} out of bounds."))?;
            let page = doc
                .pages()
                .get(idx_u16)
                .map_err(|e| format!("Failed to load page {} for printing: {e}", page_index + 1))?;

            let page_w_pts = page.width().value.max(1.0);
            let page_h_pts = page.height().value.max(1.0);

            // Auto-rotate landscape PDF pages on portrait paper (or vice versa) only if printer
            // orientation differs, maximizing crisp printable area.
            let page_landscape = page_w_pts > page_h_pts;
            let paper_landscape = area_w > area_h;
            let auto_rotate = page_landscape != paper_landscape;

            let (eff_w_pts, eff_h_pts) = if auto_rotate {
                (page_h_pts, page_w_pts)
            } else {
                (page_w_pts, page_h_pts)
            };

            let target_w = ((eff_w_pts / 72.0) * print_dpi).round().clamp(300.0, 3600.0) as i32;
            let target_h = ((eff_h_pts / 72.0) * print_dpi).round().clamp(300.0, 4800.0) as i32;

            let mut config = PdfRenderConfig::new()
                .set_target_width(target_w)
                .set_maximum_height(target_h.max(target_w))
                .render_form_data(true)
                .render_annotations(true)
                .use_print_quality(true)
                .set_reverse_byte_order(false); // Native Windows BGRA DIB order

            if auto_rotate {
                config = config.rotate(PdfPageRenderRotation::Degrees90, true);
            }

            let bitmap = page
                .render_with_config(&config)
                .map_err(|e| format!("Failed to render page {} for printing: {e}", page_index + 1))?;

            let w = bitmap.width() as u32;
            let h = bitmap.height() as u32;
            Ok((bitmap.as_raw_bytes(), w, h))
        })?;

        if unsafe { StartPage(handles.hdc) } <= 0 {
            return Err(format!("Printer failed on page {}.", page_index + 1));
        }

        let (dst_x, dst_y, dst_w, dst_h) = compute_print_dest_rect(bmp_w, bmp_h, area_w, area_h);

        let mut bmi: BITMAPINFO = unsafe { std::mem::zeroed() };
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: bmp_w as i32,
            biHeight: -(bmp_h as i32), // Top-down DIB
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            biSizeImage: 0,
            biXPelsPerMeter: 0,
            biYPelsPerMeter: 0,
            biClrUsed: 0,
            biClrImportant: 0,
        };

        let copied = unsafe {
            StretchDIBits(
                handles.hdc,
                dst_x,
                dst_y,
                dst_w,
                dst_h,
                0,
                0,
                bmp_w as i32,
                bmp_h as i32,
                bgra.as_ptr() as *const core::ffi::c_void,
                &bmi,
                DIB_RGB_COLORS,
                SRCCOPY,
            )
        };

        if copied == 0 {
            let _ = unsafe { EndPage(handles.hdc) };
            return Err(format!(
                "Failed to transfer page {} to the printer driver.",
                page_index + 1
            ));
        }

        if unsafe { EndPage(handles.hdc) } <= 0 {
            return Err(format!("Printer rejected end of page {}.", page_index + 1));
        }
    }

    let end_res = unsafe { EndDoc(handles.hdc) };
    handles.doc_started = false;
    let _ = ptr::null::<u8>(); // silence unused warning if refactored
    if end_res <= 0 {
        return Err("Failed to finalize print job.".to_string());
    }

    Ok(PrintDocumentOutcome {
        printed_pages: total_spool,
        cancelled: false,
    })
}

#[cfg(not(windows))]
pub fn print_pdf_with_dialog<F>(
    _pdf_engine: &PdfEngine,
    _pdf_path: &Path,
    _password: Option<String>,
    _owner_hwnd: isize,
    _on_progress: F,
) -> Result<PrintDocumentOutcome, String>
where
    F: FnMut(PrintProgressPayload),
{
    Err("Native printing is currently supported on Windows only.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_print_dest_rect_centers_and_preserves_aspect_ratio() {
        // Portrait A4-like bitmap (1000x1414) on wider paper (2000x2000)
        let (x, y, w, h) = compute_print_dest_rect(1000, 1414, 2000, 2000);
        assert_eq!(y, 0);
        assert_eq!(h, 2000);
        assert!((w - 1414).abs() <= 2);
        assert!((x - (2000 - w) / 2).abs() <= 1);

        // Landscape bitmap (2000x1000) on tall paper (1000x2000)
        let (x2, y2, w2, h2) = compute_print_dest_rect(2000, 1000, 1000, 2000);
        assert_eq!(x2, 0);
        assert_eq!(w2, 1000);
        assert_eq!(h2, 500);
        assert_eq!(y2, 750);
    }

    #[test]
    fn expand_print_page_sequence_handles_collated_and_uncollated_copies() {
        assert_eq!(
            expand_print_page_sequence(2, 4, 10, 2, true),
            vec![1, 2, 3, 1, 2, 3]
        );
        assert_eq!(
            expand_print_page_sequence(2, 4, 10, 2, false),
            vec![1, 1, 2, 2, 3, 3]
        );
        assert_eq!(expand_print_page_sequence(1, 99, 3, 1, true), vec![0, 1, 2]);
    }
}
