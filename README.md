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

- **Read & Search**
  - Clean continuous page viewer with zoom (`Fit Width`, `Fit Page`, `Ctrl+Wheel`), page thumbnails, document outline bookmarks, and `Ctrl+F` search highlighting.
  - Link folders on your computer (`Documents`, `Downloads`, etc.) to browse subfolders, star **Favorites**, jump to **Recents**, preview pages in a side panel, and search across both file names and document text (`Ctrl+K`).
  - Supports opening PDFs directly from Windows File Explorer (`Open with -> LocalPDF`).

- **Merge, Split & Organize Pages**
  - **Merge PDF:** Combine multiple PDFs in file order, filter page ranges per file, or expand into a visual page grid to mix and rotate individual pages across documents.
  - **Split PDF:** Extract custom page ranges (as separate files or a single combined PDF), split every *N* pages, or separate pages into individual files.
  - **Organize Pages:** Drag thumbnails to reorder, click pages to select or deselect individually (or `Shift+Click` for ranges), rotate or delete pages with quick Undo, insert blank pages or pages from another PDF (auto-scrolled and highlighted), with pinned action and save bars.

- **Compress PDF**
  - Choose between **High Quality**, **Balanced**, **Maximum**, or **Target Size** (such as `< 2 MB`) while keeping text sharp and searchable, starting compression on demand with instant cancellation.
  - Compare **Before** and **After** visual quality side by side before saving, or compress multiple files in batch.

- **Edit PDF, Sign & Fill Forms**
  - **Add Text & Cover & Text:** Add new text boxes anywhere or drag **Cover & Text** over existing text (on both digital and scanned PDFs) to match the paper background color and type replacement text on top, with built-in Arabic/RTL shaping and bidirectional text support.
  - **Signatures & Images:** Draw a smooth handwritten signature, upload a photo of a signature on paper (with automatic background removal), or place images and stamps.
  - **Markup & Forms:** Highlight, underline, strikethrough, draw freehand ink or shapes (`Box`, `Circle`, `Line`, `Arrow`), and fill interactive PDF form fields (with an option to flatten fields on save).
  - **Re-Editable Layers:** Click any inserted text, cover box, signature, image, highlight, drawing, or shape to move, resize, edit, or delete it anytime — even after reopening a PDF saved by LocalPDF.
  - Full multi-step Undo/Redo (`Ctrl+Z` / `Ctrl+Y`) and automatic crash-recovery drafts.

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
| **Setup Installer (`.exe`)** | `nsis/LocalPDF_0.1.0_x64-setup.exe` | Standard per-user Windows installation with Start Menu shortcuts and `.pdf` `"Open with"` integration |
| **MSI Installer (`.msi`)** | `msi/LocalPDF_0.1.0_x64_en-US.msi` | Managed or silent Windows deployments (`msiexec`) |
| **Portable Archive (`.zip`)** | `portable/LocalPDF-0.1.0-win-x64-portable.zip` | Zero-install flat folder (`LocalPDF.exe`, `pdfium.dll`, `portable.marker`); stores all app data inside `.\data\` |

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
│   │   ├── viewer/             # Document viewer, search, and form filling
│   │   └── tools/              # Merge, Split, Compress, Organize, and Edit tools
│   ├── lib/                    # Typed IPC client and shared data models
│   └── stores/                 # Application state
└── src-tauri/                  # Rust backend
    ├── resources/              # Local build input location for pdfium.dll (gitignored)
    ├── src/
    │   ├── commands/           # IPC command handlers
    │   ├── fs_safe/            # Atomic save transactions and Recycle Bin actions
    │   ├── index/              # SQLite FTS5 full-text index and folder watcher
    │   └── pdf/                # Rendering, merge/split, compression, text/form editing
    └── tests/                  # End-to-end integration tests
```

---

## License

Released under the [MIT License](LICENSE). Third-party open-source notices are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
