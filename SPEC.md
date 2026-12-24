# LocalPDF — Product & Technical Specification

**Target Platform:** Windows 10 & Windows 11 (x64)

LocalPDF is a minimal desktop PDF manager, viewer, and editor for Windows. It combines a **Tools Dashboard**, a **Folder Browser** with instant full-text search, and a **Document Viewer & Editor** — operating completely offline with non-destructive file handling and permissive open-source licensing.

---

## 1. Design Principles & Scope

### 1.1 Core Principles
1. **Offline by Construction:** All PDF processing runs locally on the user's machine. There are no cloud uploads, external APIs, telemetry endpoints, remote fonts, or background update checks.
2. **Minimal & Focused UX:** Avoids cluttered multi-ribbon interfaces. Users switch cleanly between a **Tools** view (`Merge`, `Split`, `Compress`, `Organize Pages`, `Edit`, `Images & PDF`, `Protect & Unlock`, `Metadata & Privacy`), a **Folder Browser** (`Recents`, `Favorites`, and linked folders with a quick preview panel), and a **Multi-Tab Document Viewer**.
3. **Safe by Default:** Original files are never silently overwritten. Tools default to **Save as Copy**; explicit **Replace Original** uses verified atomic staging writes and moves the previous file to the Windows **Recycle Bin**.
4. **Fast on Everyday Documents:** Tuned for low memory usage and instant responsiveness on typical personal and office workloads (1–50 pages, <25 MB, and dozens to hundreds of files across linked folders).

### 1.2 Explicit Non-Goals & Intentional Omissions
- Cloud sync, user accounts, web sharing links, or remote AI services.
- Proprietary virtual tag/collection databases (organization uses real Windows folders alongside `Favorites` and `Recents`).
- **Background OCR daemons:** Scanned and complex pages are handled visually via **Cover & Text** in the editor.
- **Raw content-stream "Edit Text" / paragraph reflow:** Replacing existing PDF text uses **Cover & Text** over the page background rather than mutating subset-font glyph runs directly.
- **Watermarks** and **True Permanent Redaction** (intentionally omitted from the personal toolset).
- **Separate Permissions Password and granular PDF permission checkboxes** in Protect PDF (intentionally uses a single document password only).
- **Sticky Notes** in Edit PDF markup (intentionally omitted).
- **Typed-font signatures and signature ink color pickers** (Signatures intentionally support **Saved**, **Draw** in single dark ink `#0F172A`, and **Upload Image** only).
- **Cryptographic X.509 / `.pfx` PKI certificate signing or validation** (signatures are visual handwritten/image stamps).
- **On-disk thumbnail caches** (page thumbnails stay strictly in RAM per session).

### 1.3 Open-Source Licensing Requirement
All runtime libraries, native engines, and UI packages use permissive open-source licenses (`MIT`, `Apache-2.0`, `BSD-3-Clause`, `0BSD`, `ISC`, `Zlib`, `Unicode-3.0`, `CC0-1.0`, `Public Domain`) or unmodified weak file-level copyleft (`MPL-2.0` via transitive Tauri dependencies), keeping the project free of strong copyleft (`GPL` / `AGPL`) restrictions. Full notices are maintained in `THIRD_PARTY_NOTICES.md`.

### 1.4 UI, Copy & Icon Conventions
- **Consistent Feature Accent Colors:** Every PDF feature uses a dedicated accent color consistently across the **Tools** dashboard (`ToolHub.tsx`), tool headers, and browser row hover quick-actions (`BrowserShell.tsx`):
  - **Open in Viewer / Merge PDF:** `rose` (`text-rose-600 dark:text-rose-400`)
  - **Edit PDF:** `violet` (`text-violet-600 dark:text-violet-400`)
  - **Organize Pages:** `sky` (`text-sky-600 dark:text-sky-400`)
  - **Split PDF:** `orange` (`text-orange-600 dark:text-orange-400`)
  - **Compress PDF:** `emerald` (`text-emerald-600 dark:text-emerald-400`)
  - **Images & PDF:** `indigo` (`text-indigo-600 dark:text-indigo-400`)
  - **Protect & Unlock PDF:** `teal` (`text-teal-600 dark:text-teal-400`)
  - **Metadata & Privacy:** `amber` (`text-amber-600 dark:text-amber-400`)
- **Feature vs. File Action Separation:** In file browser rows (**Recents**, **Favorites**, **Folders**), hover quick-action buttons display colored feature icons first, separated by a thin vertical divider from neutral monochrome file-management icons (`Rename`, `Move`, `Show in Explorer`, `Remove`), with destructive actions (`Recycle Bin`) highlighting `rose` on hover. Any newly added PDF tool should assign a distinct accent color and follow this same pattern.
- **Pinned Actions, Scrolling Headers:** Tool title/subtitle headers scroll away naturally with page content, while primary action toolbars and save/commit footers stay pinned in view.
- **Minimal Surfaces & Non-Duplicated Controls:**
  - The **Tools** dashboard (`ToolHub.tsx`) shows clean, uniform tool cards with no corner badges or duplicate browse/drop footers (the top-bar **Open PDF** button and window-wide drag-and-drop suffice).
  - The **Quick Preview** pane (`QuickPreviewPane.tsx`) keeps only **Open in Viewer** and **Edit PDF** (the full single-file tool set lives in browser row hover actions).
  - Empty **Favorites** and **Recents** views show helper text only without a duplicate **Add Folder** button.
  - Multi-file tools (**Merge PDF**, **Compress PDF**, **Images & PDF**) reject duplicate file paths and show a brief auto-dismissing floating toast (`"<filename>" is already in the list.`).
  - UI copy and error messages avoid technical jargon or framework/library names; code comments explain current behavior only (no conversation/milestone history or third-party product references).

---

## 2. Architecture Overview

### 2.1 Technology Stack
- **Desktop Shell & Native Backend:** Tauri v2 (`Rust`, `MIT / Apache-2.0`) using Windows WebView2.
- **Frontend UI:** React 19, TypeScript, Vite, Tailwind CSS, Zustand, `@dnd-kit` (`MIT` / `Apache-2.0`), and Lucide Icons (`ISC`).
- **PDF Rendering & Page-Object Engine:** PDFium (`pdfium.dll`, `BSD-3-Clause`, non-V8/non-XFA build) bound once per process behind a 2-tier priority gate (`PriorityPdfiumGate`: interactive UI preempts background FTS5 indexing) with off-lock fast PNG encoding (`FilterType::Sub`) and cached stripped overlay bytes.
- **Structural PDF, Encryption, Printing & Image Pipeline:** `lopdf`, `image`, `flate2`, `aes`, `cbc`, `getrandom`, `sha2`, and `windows-sys` (`MIT / Apache-2.0`) for DPI-aware image downsampling, JPEG/Flate recompression, `/SMask` alpha preservation, SHA-256 stream deduplication, bookmark remapping, AcroForm catalog merge + collision namespacing, ISO 32000-2 AES-256 (`V=5, R=6`) encryption, native Windows GDI printing (`PrintDlgW` + `StretchDIBits`), lossless JPEG `/DCTDecode` image-to-PDF assembly, metadata editing/sanitizing, and `/LocalPDFOverlay` Form XObject / `/PieceInfo` round-trip metadata embedding.
- **Local Search & Folder Sync:** SQLite with **FTS5** via `rusqlite` (`bundled`, `MIT`) using a dedicated read-only WAL connection alongside writes, and filtered `notify` (`CC0-1.0`, Windows `ReadDirectoryChangesW`).
- **Windows File Safety & Error Modeling:** `trash` (`MIT`, Windows Shell `IFileOperation` Recycle Bin integration), `zeroize` (`MIT / Apache-2.0`, wiping session passwords from memory), and `thiserror` (`MIT / Apache-2.0`).
- **Fonts:** Standard Windows system fonts (`C:\Windows\Fonts`) with built-in PDF Base-14 fallback for text editing.

### 2.2 Component Diagram

```mermaid
flowchart TD
    subgraph UI["Frontend UI (React + TypeScript + Tailwind)"]
        Nav["Sidebar & Header: Tools | Recents | Favorites | Folders | Search"]
        Hub["Tools: Merge • Split • Compress • Organize • Edit • Images • Protect • Metadata"]
        Browser["Folder Browser + Search Snippets + Quick Preview"]
        Canvas["Multi-Tab Document Viewer & Editor Canvas"]
    end

    subgraph IPC["Local IPC Bridge (Offline CSP)"]
        Cmd["Typed JSON Commands"]
        Bin["Raw Binary PNG Buffers (Pages & Thumbnails)"]
    end

    subgraph Core["Rust Backend"]
        Engine["PDFium Engine\nRender • Text Copy • Print • Decrypt • RTL Shaping • Overlays • Forms"]
        Struct["Structural & Compression Pipeline\nResampling • <2MB Target • Images • AES-256 • Metadata • Bookmarks"]
        Index["Folder Watcher & SQLite FTS5 Index\nFilenames • Metadata • Full Text • Move Tracking"]
        SafeFS["Safe File Transaction Layer\nStaging Write • Integrity Check • Lock Check • Recycle Bin Swap"]
    end

    UI <--> IPC
    IPC <--> Engine
    IPC <--> Struct
    IPC <--> Index
    Engine --> SafeFS
    Struct --> SafeFS
```

---

## 3. Functional Specification

### 3.1 Local Indexing & Search
- Linking a folder indexes `.pdf` metadata (`path`, `size`, `mtime`, header/footer fingerprint, `page_count`, `title`, `author`, `is_encrypted`, `has_text_layer`, `is_favorite`, `last_opened_at`) and per-page text in an SQLite FTS5 virtual table (`unicode61 remove_diacritics 2`) alongside a normalized search column (`body_norm`) that folds Arabic Presentation Forms/Lam-Alef ligatures, strips harakat/tatweel, unifies `أ/إ/آ→ا`, `ة→ه`, `ى→ي`, and `٠-٩→0-9`, and supports substring and visual-RTL fallback matching. Opened PDFs in **Recents** and starred **Favorites** outside linked folders are indexed asynchronously so `Ctrl+K` search covers them without delaying Viewer load.
- Live filesystem events (`notify`) re-index modified files, prune deleted or untracked entries after unlinking folders or clearing history, and preserve `Favorites` and `Recents` across file moves and subfolder renames.
- **Safe History & Folder Actions:** Removing or clearing entries from **Recents** only clears history without touching files on disk, and **Favorites** only toggles star state; Recycle Bin deletion is restricted to real **Folders**.
- **Privacy Rule for Encrypted PDFs:** Password-protected PDFs are indexed by filename and file size only (`is_encrypted = true`). Decrypted body text, page thumbnails, and crash-recovery drafts are never written to disk.

### 3.2 Merge PDF & Organize Pages
- **Merge PDF** supports both **File View** (reorder files and filter page subsets per file) and **Page View** (interleave, rotate, or remove individual pages across files).
- **Organize Pages** opens a thumbnail grid with click-to-toggle page checkboxes (`Shift+Click` for ranges, `Escape` / `Clear` to deselect), drag-to-reorder, 90° rotation, deletion with Undo feedback (requiring at least 1 remaining page), blank page and external PDF insertion (with smooth scroll + highlight), and pinned top action and bottom save bars.
- All tools keep their primary save/action controls pinned in view while scrolling long documents or file batches, share `InlinePasswordCard` for unlocking encrypted files, and wire locked-file recovery actions (`Retry Replace` / `Save as Copy Instead`) into `SaveErrorBanner`.
- Preserves native `/MediaBox`, `/CropBox`, and `/Rotate` per page, remaps surviving bookmarks to new page indices, and namespaces colliding root `/T` form field names across merged files.

### 3.3 Split PDF
- Supports **Custom Ranges** (e.g., `1-3, 5, 8-12`, saved as separate files or merged into one extracted PDF), **Every N Pages**, and **Separate Pages** (all pages or clicked thumbnails).
- When producing multiple output files (>3 by default), offers placing them inside a dedicated `<stem>_split\` subfolder to avoid cluttering the target directory.

### 3.4 Compress PDF
- **Presets:** *High Quality* (`200 DPI` / Q82), *Balanced* (`144 DPI` / Q70), *Maximum* (`96 DPI` / Q52), and **Target Size** (`< X MB`).
- **Target Size Ceiling:** Enforces `X × 990,000` bytes (e.g., `<= 1,980,000` bytes for `2 MB`) so output files satisfy both strict decimal (`2,000,000` B) and binary (`2,097,152` B) size validators, searching quality tiers from highest to lowest and picking the highest-quality candidate under budget.
- Preserves vector text and `/SMask` alpha channels, deduplicates identical streams by SHA-256 hash, never outputs a file larger than its input, provides a side-by-side **Before / After** visual zoom preview, and runs on explicit start (with a 500 ms double-click guard on **Cancel**) with immediate cooperative backend cancellation when cancelling, switching quality, modifying the file list, or leaving the tool. Other tools omit Cancel buttons to keep the UI uncluttered.

### 3.5 Edit PDF, Signatures, Markup & Forms
- **Add & Replace Text (with Arabic/RTL & BiDi Support):** Place movable, resizable text boxes anywhere, or drag **Cover & Text** over existing text to perimeter-sample the median paper background color (`#RRGGBB`) and paint a matching opaque cover mask underneath. Embeds matching Windows system fonts (`C:\Windows\Fonts`) with CID Unicode support (`> U+00FF`) and shared-glyph `/ToUnicode` repair, and runs pure-Rust Arabic/Persian/Urdu/Kurdish contextual shaping (Presentation Forms-A/B + Lam-Alef ligatures) and UAX #9 bidirectional reordering with automatic RTL right-alignment before writing vector text.
- **Signatures & Images:** Supports variable-width Bezier ink drawing (single dark ink default), uploaded signature photos with automatic paper-background transparency removal, and local image placement with 4-corner aspect-locked resizing and 90° rotation.
- **Markup, Round-Trip Re-Editing & Forms:** Provides a grouped **Markup** dropdown (`Highlight`, `Underline`, `Strikethrough`, `Pen`, `Box`, `Circle`, `Line`, `Arrow`) and a fixed-height contextual sub-toolbar, plus interactive form filling (`Text`, `Multiline`, `Checkbox`, `Radio`, `Combo`, `List`) with optional flattening on save, multi-step Undo/Redo, and local crash-recovery drafts. All inserted items (text boxes, cover masks, images/signatures, shapes, ink, and text markups) render into a standard `/LocalPDFOverlay` Form XObject alongside per-page `/PieceInfo /LocalPDF` metadata so reopening a LocalPDF-edited document allows clicking, moving, 4-corner resizing (or endpoint dragging on lines/arrows), recoloring, editing, or deleting any inserted item cleanly.

### 3.6 Viewer Tabs, Text Selection & Native Windows Print
- **Multi-PDF Viewer Tabs:** Open multiple PDFs concurrently (`Ctrl+Tab` / `Ctrl+Shift+Tab`, `Ctrl+W`, `Ctrl+O`, middle-click close) with deduplication by path, per-tab isolated scroll/zoom/spread/rotation/dark-reading/search/form state, an **Open Tabs** jump button in the Sidebar when navigating away, per-tab unsaved-form close guards, and immediate eviction of inactive tab bitmaps to bound RAM.
- **Text Selection & Copy (`Ctrl+C`) and Arabic-Aware In-Document Search (`Ctrl+F`):** Extracts positioned text spans via PDFium (`page.text().segments()`) for a transparent selectable HTML text layer aligned inside each rotated/zoomed page slot. Suppresses WebView2's native browser find bar globally and runs normalized full-document search (folding Arabic Presentation Forms, harakat, letter variants, Arabic-Indic digits, and visual-RTL glyph order) while merging per-character boxes into smooth per-line highlight rectangles; search inputs use `dir="auto"` for natural LTR/RTL drag selection and keyboard shortcuts match by physical key (`e.code`) for English and Arabic layouts.
- **Native Windows Print (`Ctrl+P`):** Invokes the native Windows `PrintDlgW` dialog parented to the app window and spools pages asynchronously via PDFium-to-GDI `StretchDIBits` with auto-orientation matching and live progress events, keeping password-unlocked PDFs strictly in memory.

### 3.7 Images & PDF, Protect & Unlock, and Metadata & Privacy
- **Images & PDF:** Unified two-mode tool (`Images → PDF` with drag-to-reorder, EXIF orientation, lossless RGB/Grayscale JPEG `/DCTDecode` passthrough, transparent PNG/WebP `/SMask`, and A4/Letter/Fit layouts; `PDF → Images` exporting all pages or custom ranges to PNG/JPG/WebP at 150 or 300 DPI with optional `<stem>_images\` subfolder). Window drag-and-drop routes `.jpg`/`.jpeg`/`.png`/`.webp` files directly into `Images → PDF`.
- **Protect & Unlock PDF:** Encrypts PDFs offline using ISO 32000-2 **AES-256 (`V=5, R=6, AESV3`)** with a single document password (verified via PDFium before committing); unlocks password-protected PDFs losslessly via PDFium page copy. Selecting a file stays on the active tab (`Protect PDF` or `Unlock PDF`) and displays a clear status message with a link to switch tabs if the file is already protected or unprotected.
- **Metadata & Privacy:** Reads and edits PDF Info fields (`Title`, `Author`, `Subject`, `Keywords`, `Creator`, `Producer`, with UTF-16BE Unicode support), provides a **Clear All** button that empties all fields and checks hidden-detail removal before saving through the unified footer (**Replace Original** / **Save as Copy**), and strips hidden XMP XML and third-party `/PieceInfo` bloat (preserving `/PieceInfo /LocalPDF` so LocalPDF edits stay re-editable). PDFs created or saved by LocalPDF automatically replace default `PDFium` `/Creator` and `/Producer` metadata values with `LocalPDF` without altering third-party app metadata or explicitly sanitized files.

### 3.8 Safe File Transactions
1. **Save as Copy (Default):** Suggests collision-free paths (`document_edited.pdf`, `document_edited (2).pdf`).
2. **Replace Original:**
   - Writes output bytes to `<dir>\.<stem>.<uuid>.tmp` on the same volume and calls `File::sync_all()`.
   - Verifies the `.tmp` file with PDFium (valid header/xref, expected page count `> 0`, and readable Page 1 dimensions); deletes `.tmp` and aborts on failure.
   - Checks exclusive Windows file-lock availability (`share_mode(0)`), surfacing a retry/save-copy prompt on `ERROR_SHARING_VIOLATION`.
   - Sends the previous original to the Windows **Recycle Bin** (`trash::delete`) and atomically renames `.tmp` into place.

---

## 4. Local Data Layout & Security

### 4.1 Runtime Data Directory
By default, runtime state lives under `%LOCALAPPDATA%\LocalPDF\` (or `.\data\` beside `LocalPDF.exe` when `portable.marker` is present):

```text
LocalPDF/
├── settings.json    # Theme preference and linked folder paths
├── index.db         # SQLite metadata, favorites, recents, and FTS5 full-text index
├── signatures/      # Locally saved transparent PNG signatures
└── recovery/        # Ephemeral crash-recovery edit drafts (cleared on save/discard)
```

Page thumbnails are cached strictly in memory (up to 32 MB per session) and are never written to disk.

### 4.2 Hardened Offline Security
- Zero HTTP/network client crates linked into the runtime binary.
- Strict WebView2 Content Security Policy (`default-src 'self'; img-src 'self' asset: http://asset.localhost blob: data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost;`).
- Session PDF passwords wrapped in `Zeroizing<String>`.

---

## 5. App Identity & Release Packaging

- **Identity:** `productName: "LocalPDF"`, `identifier: "com.dev1italalx.localpdf"`, `publisher: "Talal"`, repository `https://github.com/TALALxA/localpdf`.
- **License Audit:** `npm run audit:licenses` verifies all production Node.js and Windows Rust dependencies; `node ./scripts/audit-licenses.mjs --write-notices` regenerates Section 2 of `THIRD_PARTY_NOTICES.md`.
- **Local Release Packaging:** `npm run package:portable` builds the NSIS setup installer (with custom app icon and `src-tauri/nsis/hooks.nsh` post-uninstall cleanup of `%LOCALAPPDATA%\LocalPDF\` runtime data when "Delete application data" is checked), MSI installer (with `src-tauri/wix/cleanup.wxs` uninstall cleanup parity), and standalone portable `.zip` archive into `src-tauri/target/release/bundle/`.
- **CI Releases:** `.github/workflows/release.yml` runs frontend checks, license audit, Rust tests, Windows packaging, and attaches installers + `SHA256SUMS.txt` to a draft GitHub Release on `v*` tags.
