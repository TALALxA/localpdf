use crate::settings::strip_win_verbatim_prefix;
use std::path::{Path, PathBuf};

/// Extracts the first existing `.pdf` file path from CLI arguments (e.g. when
/// Windows File Explorer launches `LocalPDF.exe "C:\Docs\invoice.pdf"` via
/// "Open with"). Skips argv[0] (the executable itself) and option flags.
pub fn extract_pdf_arg<I, S>(args: I, cwd: Option<&Path>) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    for (idx, raw_arg) in args.into_iter().enumerate() {
        if idx == 0 {
            continue;
        }
        let trimmed = raw_arg.as_ref().trim().trim_matches('"');
        if trimmed.is_empty() || trimmed.starts_with('-') {
            continue;
        }

        let candidate = {
            let p = PathBuf::from(trimmed);
            if p.is_absolute() {
                p
            } else if let Some(base) = cwd {
                base.join(p)
            } else {
                p
            }
        };

        let is_pdf = candidate
            .extension()
            .and_then(|e| e.to_str())
            .map(|ext| ext.eq_ignore_ascii_case("pdf"))
            .unwrap_or(false);

        if is_pdf && candidate.is_file() {
            let normalized = candidate
                .canonicalize()
                .map(|c| strip_win_verbatim_prefix(&c))
                .unwrap_or_else(|_| candidate.to_string_lossy().into_owned());
            return Some(normalized);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn parses_spaced_windows_pdf_cli_arg_and_skips_flags() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let sub = tmp.path().join("My Invoices");
        fs::create_dir_all(&sub).expect("create dir");
        let pdf_file = sub.join("Statement 2026.PDF");
        fs::write(&pdf_file, b"%PDF-1.7\n").expect("write dummy pdf");

        let args = vec![
            "C:\\Program Files\\LocalPDF\\LocalPDF.exe".to_string(),
            "--some-flag".to_string(),
            pdf_file.to_string_lossy().into_owned(),
        ];

        let found = extract_pdf_arg(args, None);
        assert!(found.is_some());
        assert!(found.unwrap().ends_with("Statement 2026.PDF"));
    }

    #[test]
    fn ignores_non_pdf_or_missing_files() {
        let args = vec![
            "LocalPDF.exe",
            "C:\\nonexistent\\missing.pdf",
            "C:\\Windows\\notepad.exe",
        ];
        assert_eq!(extract_pdf_arg(args, None), None);
    }
}
