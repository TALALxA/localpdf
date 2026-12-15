# LocalPDF — Product & Technical Specification

**Target Platform:** Windows 10 & Windows 11 (x64)

LocalPDF is a minimal desktop PDF manager, viewer, and editor for Windows. It combines a **Tools Dashboard**, a **Folder Browser** with instant full-text search, and a **Document Viewer & Editor** — operating completely offline with non-destructive file handling and permissive open-source licensing.

---

## 1. Design Principles & Scope

### 1.1 Core Principles
1. **Offline by Construction:** All PDF processing runs locally on the user's machine. There are no cloud uploads, external APIs, telemetry endpoints, remote fonts, or background update checks.
2. **Minimal & Focused UX:** Avoids cluttered multi-ribbon interfaces. Users switch cleanly between a **Tools** view (`Merge`, `Split`, `Compress`, `Organize Pages`, `Edit`), a **Folder Browser** (`Recents`, `Favorites`, and linked folders with a quick preview panel), and a clean **Document Viewer**.
3. **Safe by Default:** Original files are never silently overwritten. Tools default to **Save as Copy**; explicit **Replace Original** uses verified atomic staging writes and moves the previous file to the Windows **Recycle Bin**.
4. **Fast on Everyday Documents:** Tuned for low memory usage and instant responsiveness on typical personal and office workloads (1–50 pages, <25 MB, and dozens to hundreds of files across linked folders).

### 1.2 Explicit Non-Goals
- Cloud sync, user accounts, web sharing links, or remote AI services.
- Proprietary virtual tag/collection databases (organization uses real Windows folders alongside `Favorites` and `Recents`).
- Background OCR daemons (scanned pages are handled visually via **Cover & Text** in the editor).
- Multi-page word-processor paragraph reflow when editing existing PDF glyph runs.
- Cryptographic X.509 / `.pfx` PKI certificate signing or validation (signatures are visual handwritten/typed/image stamps).

### 1.3 Open-Source Licensing Requirement
All runtime libraries, native engines, UI packages, and embedded fonts use permissive open-source licenses (`MIT`, `Apache-2.0`, `BSD-3-Clause`, `0BSD`, `ISC`, `Zlib`, `Unicode-3.0`, `CC0-1.0`, `Public Domain`, `SIL OFL-1.1`) or unmodified weak file-level copyleft (`MPL-2.0` via transitive Tauri dependencies), keeping the project free of strong copyleft (`GPL` / `AGPL`) restrictions. Full notices are maintained in `THIRD_PARTY_NOTICES.md`.

---

## 2. Architecture Overview

### 2.1 Technology Stack
- **Desktop Shell & Native Backend:** Tauri v2 (`Rust`, `MIT / Apache-2.0`) using Windows WebView2.
- **Frontend UI:** React 19, TypeScript, Vite, Tailwind CSS, Zustand, `@dnd-kit` (`MIT` / `Apache-2.0`), and Lucide Icons (`ISC`).
- **PDF Rendering & Page-Object Engine:** PDFium (`pdfium.dll`, `BSD-3-Clause`, non-V8/non-XFA build) bound via `pdfium-render` (`MIT / Apache-2.0`) behind a global mutex executed on background worker threads.
- **Structural PDF & Image Pipeline:** `lopdf`, `image`, and `flate2` (`MIT / Apache-2.0`) for DPI-aware image downsampling, JPEG/Flate recompression, `/SMask` alpha preservation, SHA-256 duplicate-stream deduplication, bookmark remapping, and form-field collision namespacing.
- **Local Search & Folder Sync:** SQLite with **FTS5** via `rusqlite` (`bundled`, `MIT`) and `notify` (`CC0-1.0`, Windows `ReadDirectoryChangesW`).
- **Windows File Safety:** `trash` (`MIT`, Windows Shell `IFileOperation` Recycle Bin integration) and `zeroize` (`MIT / Apache-2.0`, wiping session passwords from memory).
- **Fonts:** Standard Windows system fonts (`C:\Windows\Fonts`) with built-in PDF Base-14 fallback for text editing, plus 3 embedded script fonts (*Dancing Script*, *Great Vibes*, *Caveat*, `SIL OFL-1.1`) compiled into the UI bundle for typed signatures.

### 2.2 Component Diagram

```mermaid
flowchart TD
    subgraph UI["Frontend UI (React + TypeScript + Tailwind)"]
        Nav["Sidebar & Header: Tools | Recents | Favorites | Folders | Search"]
        Hub["Tools: Merge • Split • Compress • Organize • Edit"]
        Browser["Folder Browser + Search Snippets + Quick Preview"]
        Canvas["Document Viewer & Editor Canvas"]
    end

    subgraph IPC["Local IPC Bridge (Offline CSP)"]
        Cmd["Typed JSON Commands"]
        Bin["Raw Binary PNG Buffers (Pages & Thumbnails)"]
    end

    subgraph Core["Rust Backend"]
        Engine["PDFium Engine\nRender • Decrypt • Text Spans • Annotations • Forms"]
        Struct["Structural & Compression Pipeline\nImage Resampling • <2MB Target • Bookmarks • Stream Dedup"]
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
- Linking a folder indexes `.pdf` metadata (`path`, `size`, `mtime`, header/footer fingerprint, `page_count`, `title`, `author`, `is_encrypted`, `is_favorite`, `last_opened_at`) and per-page plain text in an SQLite FTS5 virtual table (`unicode61 remove_diacritics 2`).
- Live filesystem events (`notify`) re-index modified files, prune deleted entries, and match fingerprints on renames/moves so `Favorites` and `Recents` stay linked.
- **Safe History & Folder Actions:** Removing or clearing entries from **Recents** only clears history without touching files on disk, and **Favorites** only toggles star state; Recycle Bin deletion is restricted to real **Folders**.
- **Privacy Rule for Encrypted PDFs:** Password-protected PDFs are indexed by filename and file size only (`is_encrypted = true`). Decrypted body text, page thumbnails, and crash-recovery drafts are never written to disk.

### 3.2 Merge PDF & Organize Pages
- **Merge PDF** supports both **File View** (reorder files and filter page subsets per file) and **Page View** (interleave, rotate, or remove individual pages across files).
- **Organize Pages** opens a multi-select thumbnail grid for reordering, batch rotation, deletion (requiring at least 1 remaining page), blank page insertion, and inserting pages from another PDF.
- Preserves native `/MediaBox`, `/CropBox`, and `/Rotate` per page, remaps surviving bookmarks to new page indices, and namespaces colliding root `/T` form field names across merged files.

### 3.3 Split PDF
- Supports **Custom Ranges** (e.g., `1-3, 5, 8-12`, saved as separate files or merged into one extracted PDF), **Every N Pages**, and **Separate Pages** (all pages or clicked thumbnails).
- When producing multiple output files (>3 by default), offers placing them inside a dedicated `<stem>_split\` subfolder to avoid cluttering the target directory.

### 3.4 Compress PDF
- **Presets:** *High Quality* (`200 DPI` / Q82), *Balanced* (`144 DPI` / Q70), *Maximum* (`96 DPI` / Q52), and **Target Size** (`< X MB`).
- **Target Size Ceiling:** Enforces `X × 990,000` bytes (e.g., `<= 1,980,000` bytes for `2 MB`) so output files satisfy both strict decimal (`2,000,000` B) and binary (`2,097,152` B) size validators, searching quality tiers from highest to lowest and picking the highest-quality candidate under budget.
- Preserves vector text and `/SMask` alpha channels, deduplicates identical streams by SHA-256 hash, never outputs a file larger than its input, and provides a side-by-side **Before / After** visual zoom preview.

### 3.5 Edit PDF, Signatures, Markup & Forms
- **Editing Existing Text:** Inspects `FPDF_PAGEOBJ_TEXT` spans on the active page for inline editing or removal. Reuses the embedded font when all characters exist and size is unchanged; otherwise resolves a matching Windows system font (`C:\Windows\Fonts`) with CID Unicode support for codepoints above `U+00FF` (or built-in PDF Base-14 fallback) and repairs shared-glyph `/ToUnicode` tables after saving so spaces and hyphens stay searchable.
- **Cover & Text:** Detects scanned image-only pages and allows dragging a region to perimeter-sample the median paper background color (`#RRGGBB`), placing an opaque mask with editable text on top.
- **Signatures & Images:** Supports variable-width Bezier ink drawing, typed signatures with bundled script fonts, uploaded signature photos with automatic paper-background transparency removal, and local image placement with aspect-locked resizing and 90° rotation.
- **Markup & Forms:** Supports `Highlight`, `Underline`, `Strikethrough`, `Freehand Pen`, `Rectangle`, `Ellipse`, `Line`, `Arrow`, and `Sticky Note` annotations, plus interactive form filling (`Text`, `Multiline`, `Checkbox`, `Radio`, `Combo`, `List`) with optional flattening on save, multi-step Undo/Redo, and local crash-recovery drafts.

### 3.6 Safe File Transactions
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
├── settings.json    # Theme preference, linked folder paths, default save directory
├── index.db         # SQLite metadata, favorites, recents, and FTS5 full-text index
├── signatures/      # Locally saved transparent PNG signatures
└── recovery/        # Ephemeral crash-recovery edit drafts (cleared on save/discard)
```

Page thumbnails are cached strictly in memory (up to 32 MB per session) and are never written to disk.

### 4.2 Hardened Offline Security
- Zero HTTP/network client crates linked into the runtime binary.
- Strict WebView2 Content Security Policy (`default-src 'self'; img-src 'self' asset: http://asset.localhost blob: data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost;`).
- Session PDF passwords wrapped in `Zeroizing<String>`.
