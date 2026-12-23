use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemePreference {
    System,
    Light,
    Dark,
}

impl Default for ThemePreference {
    fn default() -> Self {
        Self::System
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default)]
    pub theme: ThemePreference,
    #[serde(default)]
    pub linked_folders: Vec<String>,
    #[serde(default)]
    pub default_save_dir: Option<String>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: ThemePreference::System,
            linked_folders: Vec::new(),
            default_save_dir: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ResolvedDataDir {
    pub path: PathBuf,
    pub is_portable: bool,
}

/// Resolves `%LOCALAPPDATA%\LocalPDF\` by default, or `<exe_dir>\data\` when
/// a `portable.marker` file sits next to `LocalPDF.exe`.
pub fn resolve_data_dir_from_exe(exe_dir: Option<&Path>) -> ResolvedDataDir {
    if let Some(dir) = exe_dir {
        if dir.join("portable.marker").is_file() {
            return ResolvedDataDir {
                path: dir.join("data"),
                is_portable: true,
            };
        }
    }

    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|| exe_dir.map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."));

    ResolvedDataDir {
        path: base.join("LocalPDF"),
        is_portable: false,
    }
}

pub struct SettingsStore {
    data_dir: PathBuf,
    settings_path: PathBuf,
    inner: Mutex<AppSettings>,
    persist_lock: Mutex<()>,
}

impl SettingsStore {
    pub fn initialize(resolved: ResolvedDataDir) -> Result<Self, String> {
        fs::create_dir_all(&resolved.path)
            .map_err(|e| format!("Failed to create app data dir {:?}: {e}", resolved.path))?;

        for sub in ["signatures", "recovery"] {
            fs::create_dir_all(resolved.path.join(sub))
                .map_err(|e| format!("Failed to create subdir {sub}: {e}"))?;
        }

        let settings_path = resolved.path.join("settings.json");
        let loaded = if settings_path.is_file() {
            match fs::read_to_string(&settings_path) {
                Ok(raw) => serde_json::from_str::<AppSettings>(&raw).unwrap_or_default(),
                Err(_) => AppSettings::default(),
            }
        } else {
            AppSettings::default()
        };

        let store = Self {
            data_dir: resolved.path,
            settings_path,
            inner: Mutex::new(loaded),
            persist_lock: Mutex::new(()),
        };
        store.persist_current()?;
        Ok(store)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn get(&self) -> AppSettings {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn set_theme(&self, theme: ThemePreference) -> Result<AppSettings, String> {
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.theme = theme;
        }
        self.persist_current()
    }

    pub fn add_linked_folder(&self, folder_path: &str) -> Result<AppSettings, String> {
        let trimmed = folder_path.trim();
        if trimmed.is_empty() {
            return Err("Folder path cannot be empty.".to_string());
        }
        let p = Path::new(trimmed);
        if !p.is_dir() {
            return Err(format!("Folder does not exist: {trimmed}"));
        }
        let normalized = p
            .canonicalize()
            .map(|c| strip_win_verbatim_prefix(&c))
            .unwrap_or_else(|_| trimmed.to_string());

        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let exists = guard
                .linked_folders
                .iter()
                .any(|f| f.eq_ignore_ascii_case(&normalized));
            if !exists {
                guard.linked_folders.push(normalized);
            }
        }
        self.persist_current()
    }

    pub fn remove_linked_folder(&self, folder_path: &str) -> Result<AppSettings, String> {
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .linked_folders
                .retain(|f| !f.eq_ignore_ascii_case(folder_path));
        }
        self.persist_current()
    }

    fn persist_current(&self) -> Result<AppSettings, String> {
        let _io_guard = self.persist_lock.lock().unwrap_or_else(|e| e.into_inner());
        let snapshot = self.get();
        let serialized = serde_json::to_string_pretty(&snapshot)
            .map_err(|e| format!("Failed to serialize settings: {e}"))?;

        let parent = self
            .settings_path
            .parent()
            .unwrap_or_else(|| Path::new("."));
        let tmp_path = parent.join(format!(".settings.{}.tmp", Uuid::new_v4().simple()));
        let write_res = (|| -> Result<(), String> {
            let mut file = fs::File::create(&tmp_path)
                .map_err(|e| format!("Failed to create temp settings file: {e}"))?;
            file.write_all(serialized.as_bytes())
                .map_err(|e| format!("Failed to write temp settings file: {e}"))?;
            file.sync_all()
                .map_err(|e| format!("Failed to flush temp settings file: {e}"))?;
            Ok(())
        })();
        if let Err(err) = write_res {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }
        if let Err(err) = fs::rename(&tmp_path, &self.settings_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed to finalize settings file: {err}"));
        }

        Ok(snapshot)
    }
}

pub fn strip_win_verbatim_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.to_string()
    } else {
        raw.into_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_portable_marker_next_to_exe() {
        let tmp = tempfile::tempdir().expect("tempdir");
        fs::write(tmp.path().join("portable.marker"), b"").expect("marker");
        let resolved = resolve_data_dir_from_exe(Some(tmp.path()));
        assert!(resolved.is_portable);
        assert_eq!(resolved.path, tmp.path().join("data"));
    }

    #[test]
    fn persists_theme_and_linked_folders_atomically() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let sample_docs = tmp.path().join("Docs");
        fs::create_dir_all(&sample_docs).expect("docs dir");

        let store = SettingsStore::initialize(ResolvedDataDir {
            path: tmp.path().join("appdata"),
            is_portable: false,
        })
        .expect("init store");

        store
            .set_theme(ThemePreference::Dark)
            .expect("set dark theme");
        let updated = store
            .add_linked_folder(&sample_docs.to_string_lossy())
            .expect("link folder");

        assert_eq!(updated.theme, ThemePreference::Dark);
        assert_eq!(updated.linked_folders.len(), 1);
        assert!(!store.data_dir().join("thumbnails").exists());
        assert!(store.data_dir().join("signatures").is_dir());
        assert!(store.data_dir().join("recovery").is_dir());
    }

    #[test]
    fn strips_windows_verbatim_and_unc_prefixes_cleanly() {
        assert_eq!(
            strip_win_verbatim_prefix(Path::new(r"\\?\C:\Users\Test\a.pdf")),
            r"C:\Users\Test\a.pdf"
        );
        assert_eq!(
            strip_win_verbatim_prefix(Path::new(r"\\?\UNC\fileserver\share\a.pdf")),
            r"\\fileserver\share\a.pdf"
        );
        assert_eq!(
            strip_win_verbatim_prefix(Path::new(r"D:\Docs\file.pdf")),
            r"D:\Docs\file.pdf"
        );
    }
}
