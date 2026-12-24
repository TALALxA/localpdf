# LocalPDF

A minimal, fast desktop PDF viewer, organizer, and editor for Windows 10 and Windows 11.

LocalPDF runs entirely on your computer with no accounts, no background network traffic, and non-destructive file saving by default.

---

## Download & Installation

Download the latest Windows 10 / 11 (x64) release from the [Releases](https://github.com/TALALxA/localpdf/releases/latest) page:

- **Setup Installer (`*-setup.exe`)** — Recommended for most users (per-user install, no admin prompt, adds Start Menu shortcut and `.pdf` `"Open with"` support).
- **Portable Archive (`*-portable.zip`)** — Extract anywhere and run `LocalPDF.exe` with no installation.
- **MSI Installer (`*.msi`)** — For managed or silent deployments.

> **First-run note:** Because releases are not signed with a paid certificate yet, Windows SmartScreen may show *"Windows protected your PC"* on the first launch. Click **More info -> Run anyway** to proceed. All official releases are built directly from this repository via [GitHub Actions](.github/workflows/release.yml) and include a `SHA256SUMS.txt` file for verification.

---

## Features

- **Read, Search & Print**
  - **Multi-PDF Tabbed Viewer:** Open multiple PDFs side-by-side in tabs (`Ctrl+Tab` / `Ctrl+W` / `Ctrl+O`, middle-click close) with independent page, scroll, zoom, spread, rotation, dark reading mode, and form-edit state.
  - **Select & Copy Text (`Ctrl+C`) + Native Windows Print (`Ctrl+P`):** Drag-select and copy text (including English and Arabic/RTL) directly from pages, and print offline through the native Windows Print dialog without creating temporary files.
  - Continuous viewer with zoom (`Fit Width`, `Fit Page`, `Ctrl+Wheel`), two-page spread, temporary view rotation, dark reading mode, filterable outline bookmarks, and case-sensitive / whole-word `Ctrl+F` search highlighting.
  - Link folders on your computer (`Documents`, `Downloads`, etc.) to browse subfolders with sorting and clickable breadcrumbs, star **Favorites**, jump to **Recents**, preview pages in a side panel, and search across file names and document text (`Ctrl+K`).
  - Supports opening PDFs directly from Windows File Explorer (`Open with -> LocalPDF`).

- **Merge, Split & Organize Pages**
  - **Merge PDF:** Combine multiple PDFs in file order, filter page ranges per file, or expand into a visual page grid to mix and rotate individual pages across documents (preserving merged bookmarks and form fields).
  - **Split PDF:** Extract custom page ranges (with presets like Split in Half / Odd / Even), split every *N* pages, or separate selected pages into individual files.
  - **Organize Pages:** Drag thumbnails to reorder, select with checkboxes or `Shift+Click`, rotate (CW / `Shift` CCW), duplicate, extract selected pages, delete with multi-step Undo/Redo (`Ctrl+Z` / `Ctrl+Y`), and insert blank pages or external PDFs.

- **Compress PDF**
  - Choose between **High Quality**, **Balanced**, **Maximum**, or **Target Size** (such as `< 2 MB`) while keeping text sharp and searchable, starting compression on demand with instant cancellation.
  - Compare **Before** and **After** visual quality side by side with synchronized scrolling before saving, or compress multiple files in batch.

- **Edit PDF, Sign & Fill Forms**
  - **Add & Replace Text:** Add new text boxes anywhere (with Left/Center/Right alignment), or drag **Cover & Text** over existing text (on both digital and scanned PDFs) to match the paper background color and type replacement text on top, with built-in Arabic/Persian/Urdu RTL shaping and bidirectional text support.
  - **Signatures & Images:** Draw a smooth handwritten signature (with stroke undo and saved signature renaming), upload a photo of a signature on paper (with automatic background removal), or place images and stamps.
  - **Markup & Forms:** Highlight, underline, strikethrough, draw freehand ink or shapes (`Box`, `Circle` with optional fill, `Line`, `Arrow`), and fill interactive PDF form fields (with an option to flatten fields on save).
  - **Re-Editable Layers & Productivity:** Multi-select (`Shift+Click` or marquee drag), nudge with arrow keys, copy/paste/duplicate (`Ctrl+C`/`V`/`D`), resize from any corner, and re-edit items anytime — even after reopening a PDF saved by LocalPDF.
  - Full multi-step Undo/Redo (`Ctrl+Z` / `Ctrl+Y`), unsaved-changes guard on navigation/close, and automatic crash-recovery drafts.

- **Images, Security & Privacy**
  - **Images & PDF:** Combine JPG, PNG (with transparency), and WebP images into a PDF (with drag-to-reorder, EXIF orientation, lossless JPEG passthrough, and A4/Letter/Fit layouts), or export PDF pages to PNG, JPG, or WebP at 150 or 300 DPI.
  - **Protect & Unlock PDF:** Lock PDFs offline with strong **AES-256** password protection or remove existing passwords.
  - **Metadata & Privacy:** View and edit PDF properties (Title, Author, Subject, Keywords, Creator, Producer) or clear all properties and hidden document details before sharing.

- **Safe File Handling**
  - All tools default to **Save as Copy** with automatic collision-safe naming (`_edited.pdf`, `_compressed.pdf`, `_merged.pdf`).
  - Choosing **Replace Original** verifies the new PDF before touching your file and moves the previous version to the Windows **Recycle Bin** so it can always be restored.

---

## Building from Source

### Prerequisites (Windows 10 / 11 x64)

- [Node.js](https://nodejs.org/) 20+ and `npm`
- [Rust](https://www.rust-lang.org/) stable (`x86_64-pc-windows-msvc`) with Visual Studio C++ Build Tools

### Development

```powershell
# Install frontend packages
npm install

# Download and verify the prebuilt PDFium binary into src-tauri/resources/
npm run setup:pdfium

# Start in desktop development mode
npm run tauri:dev
```

### Running Tests

```powershell
cd src-tauri
cargo test
```

### Building Release Packages

```powershell
# Build Windows Setup (.exe), Windows Installer (.msi), and Portable (.zip)
npm run package:portable
```

Release artifacts are written to `src-tauri/target/release/bundle/`:

| Package | Path | Use Case |
| :--- | :--- | :--- |
| **Setup Installer (`.exe`)** | `nsis/LocalPDF_0.2.0_x64-setup.exe` | Standard per-user Windows installation with Start Menu shortcuts and `.pdf` `"Open with"` integration |
| **MSI Installer (`.msi`)** | `msi/LocalPDF_0.2.0_x64_en-US.msi` | Managed or silent Windows deployments (`msiexec`) |
| **Portable Archive (`.zip`)** | `portable/LocalPDF-0.2.0-win-x64-portable.zip` | Zero-install flat folder (`LocalPDF.exe`, `pdfium.dll`, `portable.marker`); stores all app data inside `.\data\` |

---

## Project Structure

```text
localpdf/
├── .github/workflows/
│   └── release.yml             # Automated Windows build, tests, and draft releases
├── LICENSE                     # MIT License
├── THIRD_PARTY_NOTICES.md      # Open-source attributions and license texts
├── SPEC.md                     # Product and technical specification
├── scripts/
│   ├── setup-pdfium.ps1        # Fetches and SHA-256 verifies pdfium.dll
│   ├── audit-licenses.mjs      # Audits production licenses and updates notices
│   └── package-portable.ps1    # Builds installers and standalone portable .zip
├── src/                        # React + TypeScript UI
│   ├── components/
│   │   ├── layout/             # Navigation sidebar and search header
│   │   ├── hub/                # Tools dashboard
│   │   ├── browser/            # Folder browser, search results, quick preview
│   │   ├── viewer/             # Multi-tab document viewer, text layer, search, print, forms
│   │   └── tools/              # Merge, Split, Compress, Organize, Edit, Images, Protect, Metadata
│   ├── lib/                    # Typed IPC client and shared data models
│   └── stores/                 # Application state
└── src-tauri/                  # Rust backend
    ├── resources/              # Local build input location for pdfium.dll (gitignored)
    ├── nsis/ & wix/            # NSIS & MSI installer uninstall cleanup hooks
    ├── src/
    │   ├── commands/           # Domain-split IPC handlers (library, viewer, tools, editor)
    │   ├── fs_safe/            # Atomic save transactions and Recycle Bin actions
    │   ├── index/              # SQLite FTS5 full-text index and folder watcher
    │   └── pdf/                # Rendering, printing, merge/split, compression, images, AES-256, metadata, editor
    └── tests/                  # End-to-end integration tests
```

---

## License

Released under the [MIT License](LICENSE). Third-party open-source notices are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
