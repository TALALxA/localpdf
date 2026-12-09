# LocalPDF

**LocalPDF** is a 100% local, offline, minimal Windows 10/11 desktop PDF manager and editor built with **Tauri v2 (Rust + WebView2)**, **React 19**, **TypeScript**, and **Google PDFium (`BSD-3-Clause`)**.

- **100% Offline by Construction:** Zero cloud uploads, zero telemetry, zero HTTP/network crates linked into the runtime binary, zero external font/icon CDNs, and a hardened WebView2 offline CSP.
- **Safe by Default:** All tools default to **Save as Copy** with collision-free naming. Explicit **Replace Original** writes and fsyncs a staging `.tmp` file on the same volume, verifies output integrity via PDFium, checks Windows exclusive file locks, moves the previous original to the **Windows Recycle Bin**, and swaps atomically.
- **100% Permissive Open-Source Stack:** Uses exclusively permissive licenses (`MIT`, `Apache-2.0`, `BSD-3-Clause`, `CC0-1.0`, `SIL OFL-1.1`) — zero `GPL` / `AGPL` dependencies.

---

## Core Features

1. **iLovePDF-Style Tool Hub (5 Focused Workflows)**
   - **Merge PDF:** Combine multiple PDFs in file order or expand into a visual page-thumbnail grid to interleave, rotate, and reorder pages across documents (preserving UTF-16BE bookmarks and namespacing colliding AcroForm root fields).
   - **Split PDF:** Extract custom page ranges (separate files or 1 merged extract), split at fixed page intervals, or burst pages (auto-creating a clean `<name>_split\` subfolder when outputting >3 files).
   - **Compress PDF (`< 2 MB` Portal Mode):** High Quality, Balanced, Maximum, and **Target `< 2 MB`** mode (enforcing `<= 1,980,000 bytes` per `2 MB` so files pass both decimal `2,000,000` and binary `2,097,152` upload portals), with batch support and a **Side-by-Side Before/After Visual Quality Preview**. Vector text stays 100% sharp and searchable.
   - **Organize Pages:** Multi-select thumbnail grid (`Click`, `Ctrl+Click`, `Shift+Click`) to reorder, batch-rotate, delete, insert blank pages, or insert pages from another PDF.
   - **Edit PDF:**
     - **In-Place Existing Text Editing:** Click detected `FPDF_PAGEOBJ_TEXT` lines to edit or delete text directly in the PDF content stream, with automatic TrueType subset-font fallback (`C:\Windows\Fonts` + bundled offline `SIL OFL-1.1` fonts).
     - **Cover & Text (Scanned Pages):** Perimeter-samples paper background color (`#RRGGBB`) to mask and type cleanly over scanned image pages.
     - **Visual E-Signatures:** Draw variable-width Bezier ink, type with 3 bundled offline OFL cursive fonts (*Dancing Script*, *Great Vibes*, *Caveat*), or upload a signature photo with automatic paper-background transparency removal.
     - **Markup & AcroForms:** Highlight, Underline, Strikethrough, Freehand Pen, Shapes (`Rectangle`, `Ellipse`, `Line`, `Arrow`), Sticky Notes, interactive AcroForm filling (`Text`, `Multiline`, `Checkbox`, `Radio`, `Combo`, `List`) + optional **Flatten form fields on save**, multi-step `Undo`/`Redo` (`Ctrl+Z` / `Ctrl+Y`), and local crash-recovery drafts.
2. **Linked-Folder File Browser & Instant Full-Text Search**
   - Link real Windows folders (`Documents`, `Downloads`, etc.) indexed in place via **SQLite FTS5** + live `notify` (`ReadDirectoryChangesW`) filesystem sync.
   - Instant `Ctrl+K` full-text + filename search with matched page numbers and text snippets (encrypted PDFs are indexed by filename only; decrypted text, thumbnails, and recovery drafts never touch disk).
   - Real filesystem actions: create subfolder, collision-safe rename/move, delete to Windows Recycle Bin, Reveal in File Explorer, `Favorites`, `Recents`, and right-side **Quick Preview**.
3. **Clean PDF Viewer & Windows Explorer `"Open With"`**
   - High-DPI continuous page canvas, Zoom (`Fit Width`, `Fit Page`, `Ctrl+Wheel`), page thumbnails & outline bookmarks drawer, `Ctrl+F` search highlighting, direct in-viewer AcroForm filling, and 1-click handoff to `Edit`, `Organize`, `Split`, or `Compress`.

---

## Development & Testing

### Prerequisites (Windows 10 / 11 x64)
- **Node.js** `20+` & `npm`
- **Rust** stable (`x86_64-pc-windows-msvc`) + Visual Studio C++ Build Tools

### Commands

```powershell
# 1. Install frontend dependencies
npm install

# 2. Fetch & SHA-256 verify pinned BSD-3-Clause pdfium.dll into src-tauri/resources/
npm run setup:pdfium

# 3. Launch LocalPDF in desktop development mode
npm run tauri:dev

# 4. Run full Rust unit & end-to-end integration test suite (src-tauri/)
cd src-tauri
cargo test
```

---

## Windows Release Installer & Portable `.zip` Packaging

```powershell
# Build Windows NSIS (.exe) + MSI (.msi) installers AND standalone Portable .zip
npm run package:portable
```

Build outputs under `src-tauri/target/release/bundle/`:
- **NSIS Per-User Installer (`.exe`):** `nsis/LocalPDF_0.1.0_x64-setup.exe` (registers `.pdf` `"Open With"` association)
- **Windows Installer (`.msi`):** `msi/LocalPDF_0.1.0_x64_en-US.msi`
- **Standalone Portable Archive (`.zip`):** `portable/LocalPDF-0.1.0-win-x64-portable.zip` (includes `LocalPDF.exe`, `portable.marker`, `resources\pdfium.dll`, and `resources\fonts\`; stores all runtime data inside `.\data\`)

---

## Local Data Locations
- **Installed Mode:** `%LOCALAPPDATA%\LocalPDF\` (`settings.json`, `index.db`, `thumbnails\`, `signatures\`, `recovery\`)
- **Portable Mode (`portable.marker` next to `LocalPDF.exe`):** `.\data\`

See [SPEC.md](./SPEC.md) for the complete architectural and product specification.
