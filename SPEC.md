# LocalPDF — Product & Technical Specification (`SPEC.md`)

> **Status:** Draft awaiting user approval (no application code written yet)  
> **Target Platform:** Windows 10 & Windows 11 (x64)  
> **Core Mandate:** 100% local, offline, minimal Windows desktop PDF manager and editor—combining an **iLovePDF-style Tool Hub** with a **Linked-Folder File Browser** and **Clean PDF Viewer/Editor**, zero cloud/network activity, safe non-destructive file handling, and strictly permissive open-source licensing.

---

## 1. Product Vision, Scope & Guardrails

### 1.1 Vision & UX Principles
1. **100% Local & Offline by Construction:** Every PDF byte stays on the user's Windows PC. No cloud uploads, no external APIs, no telemetry, no remote fonts/icons, and no update pings.
2. **Minimal & Clutter-Free:** Avoid Adobe Acrobat's ribbon/menu bloat. Combine a clean **File Browser** (linked Windows folders, search, quick preview) with an **iLovePDF-style Tool Hub** of focused, step-by-step workflows (**Merge**, **Split**, **Compress**, **Organize Pages**, **Edit**) and a distraction-free **PDF Viewer**.
3. **Safe by Default:** Original PDFs are never silently mutated or risked. All tools default to saving a new copy; explicit in-place replacement uses validated atomic temp writes and sends the previous original to the **Windows Recycle Bin**.
4. **Right-Sized for Personal Workloads:** Optimized for fast startup, low memory footprint, and instant responsiveness on personal documents (typically 1–50 pages, <25 MB, and dozens to a few hundred files across linked folders).

### 1.2 Explicit Non-Goals (Anti-Bloat Scope Guardrails)
To keep the app minimal without unnecessary features, the following are **explicitly out of scope**:
- Cloud sync, user accounts, sharing links, or AI/LLM chat features.
- Virtual app-only tag/collection taxonomies (organization uses real Windows folders + `Favorites` and `Recents`).
- Background or built-in OCR engine (scanned pages are handled gracefully via visual Cover & Text overlay in the Editor).
- Word-processor multi-line paragraph reflow across pages when editing existing PDF text.
- Cryptographic X.509 / `.pfx` PKI digital certificate signing or validation (signatures are visual e-signatures).
- Dedicated permanent redaction workflow or extra `Protect PDF` / `Unlock PDF` tool cards on the Home Hub (password-protected PDFs are prompted in memory seamlessly when opened in any view/tool).

### 1.3 Licensing Constraint
All runtime libraries, engines, UI packages, and bundled fonts MUST use **permissive open-source licenses** (`MIT`, `Apache-2.0`, `BSD-2/3-Clause`, `ISC`, `Zlib`, `CC0/Public Domain`, `SIL OFL-1.1`) so the application remains free of copyleft (`GPL` / `AGPL`) obligations and safe for both personal use and future closed-source commercial distribution.

---

## 2. Independent Tech Stack & Architecture Evaluation

### 2.1 Why Permissive Licensing Disqualifies Common PDF Engines
Many well-known PDF engines use strict copyleft licenses that prohibit closed-source commercial distribution without paid commercial seats:
- **Disqualified (`AGPL-3.0` / `GPL`):** `MuPDF` / `PyMuPDF` (`fitz`), `Ghostscript`, `iText 7+`, `Poppler`, `PyQt`.
- **Qualified (`BSD` / `Apache-2.0` / `MIT`):** **Google PDFium** (`BSD-3-Clause`, Chromium/Edge's native C++ PDF engine), **`pdfium-render`** (`MIT OR Apache-2.0`), **`lopdf`** (`MIT`), **`QPDF`** (`Apache-2.0`), **`PDF.js`** (`Apache-2.0`), **`pdf-lib`** (`MIT`).

### 2.2 Desktop Framework Comparison for Windows 10/11

| Criterion | **Tauri v2 (Rust + WebView2 + React/TS)** *(Selected)* | **.NET 8/9 (WPF / WinUI 3 + C#)** | **Electron (Node.js + React/TS)** | **Python (PySide6) / Flutter Desktop** |
| :--- | :--- | :--- | :--- | :--- |
| **Modern Minimal Card & Canvas Editor UX** | **Excellent** — HTML5 Canvas/SVG + React/Tailwind builds crisp iLovePDF cards, drag-and-drop page grids, smooth signature ink, and WYSIWYG text overlays cleanly | **Moderate/Hard** — XAML requires heavy custom control boilerplate for interactive PDF canvas overlays, inline text editing, and split zoom previews | **Excellent** — Same web UI capabilities as Tauri | **Moderate** — Custom PDF WYSIWYG overlay controls & text boxes are much stiffer than DOM/SVG/Canvas |
| **Permissive PDF Editing, Forms & Compression** | **Excellent** — Rust `pdfium-render` wraps PDFium's `fpdf_edit.h` (direct text/image page-object mutation, subset font loading, AcroForms, AES-256) + Rust `image`/`lopdf` stream compression | **Weak without Commercial SDKs** — Free MIT C# libs (`PdfSharp`) lack modern AES-256 R6, AcroForm rendering, & content-stream text editing, forcing raw C P/Invoke over `pdfium.dll` anyway | **Poor in Pure JS** — `pdf-lib` (unmaintained) cannot open encrypted PDFs, cannot edit existing text streams, and cannot recompress embedded images without native addons | **Blocked/Limited** — Python's best engine (`PyMuPDF`) is AGPL; Dart lacks a permissive structural PDF editor/compressor |
| **Installer Size & Idle RAM** | **~12–18 MB** installer (uses Windows 10/11 built-in Edge WebView2), **~60–110 MB** RAM | **~15–70 MB** (framework-dependent vs self-contained), **~70–130 MB** RAM | **~150–200 MB** installer (bundles duplicate Chromium), **~300–500 MB** RAM | Python: **120–250 MB** PyInstaller bundle, slow cold start; Flutter: **~25 MB** + native FFI bridge |
| **Windows OS Integration** | Native Windows Recycle Bin (`IFileOperation`), `ReadDirectoryChangesW` folder watcher, `"Open With"` CLI args, native file dialogs | Native first-class Win32/.NET APIs | Node native modules / Electron shell APIs | Good via Win32 bindings / plugins |
| **Strict Zero-Network Guarantee** | Compile-time absence of HTTP crates in Rust + WebView CSP `connect-src 'none'` | Must enforce manually by discipline | Chromium background traffic must be stripped/disabled carefully | Manual discipline |

### 2.3 Chosen Stack & Trade-offs

#### Selected Technology Stack
- **Application Shell & Native Core:** **Tauri v2** (`Rust`, `MIT/Apache-2.0`) targeting Windows 10/11 WebView2.
- **Frontend UI:** **React 19 + TypeScript + Vite + Tailwind CSS + Zustand + dnd-kit + Lucide Icons** (`MIT`).
- **Primary Native PDF Engine:** **PDFium** (`pdfium-win-x64.dll`, non-V8/non-XFA build, `BSD-3-Clause`) accessed safely from Rust via **`pdfium-render`** (`MIT/Apache-2.0`).
  - Handles: high-DPI page & thumbnail rendering, text extraction + character/span bounding boxes, AES-128/256 & RC4 password decryption, page import/merge/split/rotate/delete, AcroForm reading & filling, standard PDF annotations, and **low-level `FPDFPageObj` in-place text & image object editing** (`fpdf_edit.h`).
- **Structural PDF & Compression Pipeline:** **PDFium Image Object Re-encoder + Rust `image` / `fast_image_resize` / `jpeg-encoder` / `flate2` + `lopdf`** (`MIT/Apache-2.0`).
  - Handles: inspecting effective rendered DPI of embedded `FPDF_PAGEOBJ_IMAGE` / XObject streams, high-quality Lanczos3 downsampling, JPEG/Flate recompression, SHA-256 duplicate stream deduplication, `/ObjStm` object-stream packing, `/Outlines` (bookmark) remapping, AcroForm field-collision namespacing, and the **`< 2 MB` adaptive target-size optimizer**.
- **Local Search & Metadata Store:** **SQLite with FTS5** via **`rusqlite`** (`bundled-full`, `MIT` + Public Domain) + **`notify`** (`CC0-1.0`, Windows `ReadDirectoryChangesW` watcher).
- **Safe Windows File Operations:** **`trash`** crate (`MIT`, wraps Windows Shell `IFileOperation` for Recycle Bin moves), **`windows-sys`** (`MIT/Apache-2.0`, file-lock checks), and **`zeroize`** (`MIT/Apache-2.0`, wiping in-memory PDF passwords).
- **Offline Fonts:** Local Windows system fonts (`C:\Windows\Fonts`) + bundled `SIL OFL-1.1` metric-compatible fallback fonts (*Liberation Sans / Serif / Mono*, *Carlito*) and 3 offline cursive signature fonts (*Dancing Script*, *Great Vibes*, *Caveat*).

#### Key Architectural Trade-offs & Mitigations
1. **Binary IPC for Rendered Pages (Avoiding Base64 JSON Overhead):** Passing high-DPI page renders over JSON IPC would add latency. *Mitigation:* Serve rendered page bitmaps/WebP buffers and thumbnails via Tauri's raw binary `ipc::Response` (`ArrayBuffer`) / custom local protocol so page turns take `<10 ms`.
2. **Bundling `pdfium.dll` (~5 MB):** Adds ~5 MB to the app bundle, in exchange for exact Chromium-grade PDF rendering fidelity, AES-256 decryption, AcroForm support, and native `fpdf_edit.h` content-stream mutation under a permissive `BSD-3-Clause` license.
3. **Local Toolchain Setup Note:** This PC currently has `node` and `npm` installed; installing the Rust toolchain (`rustup` + MSVC build tools) and placing the prebuilt `pdfium.dll` in `src-tauri/resources/` will be part of initial project scaffolding once approved.

### 2.4 System Architecture Diagram

```mermaid
flowchart TD
    subgraph UI["Frontend UI (Windows WebView2 — React + TypeScript + Tailwind)"]
        Nav["Minimal Shell: Tool Hub | File Browser | PDF Viewer"]
        Hub["Tool Hub Workflows: Merge • Split • Compress • Organize • Edit"]
        Browser["Linked Folders Browser + FTS Search Bar + Quick Preview"]
        Canvas["Interactive Viewer & Editor Canvas (Text, Ink, Signatures, Forms)"]
    end

    subgraph IPC["Tauri v2 Local Bridge (CSP: connect-src 'none')"]
        Cmd["Typed Commands (JSON Metadata)"]
        Bin["Binary Buffers (Rendered Pages, Thumbnails)"]
    end

    subgraph Core["Rust Native Backend (100% Offline)"]
        PDFium["PDFium Engine (pdfium-render / BSD-3)\nRender • Decrypt • Page Objects • In-Place Text Edit • Forms • Annots"]
        Struct["Compression & Structural Pipeline (image + lopdf)\nDPI Downsampling • <2MB Optimizer • Bookmarks • Stream Dedup"]
        Index["Folder Watcher & Indexer (notify + SQLite FTS5)\nFilenames • Metadata • Full Text • Favorites • Recents"]
        SafeFS["Safe File Transaction Manager\nTemp Write • PDF Verify • Lock Check • Windows Recycle Bin Swap"]
    end

    UI <--> IPC
    IPC <--> PDFium
    IPC <--> Struct
    IPC <--> Index
    PDFium --> SafeFS
    Struct --> SafeFS
```

---

## 3. UX Architecture & Navigation

### 3.1 Minimal Shell Layout
The main window features a clean, clutter-free layout supporting **Windows 10/11 Light & Dark Mode** (auto-synced with OS preference plus a 1-click manual toggle):

1. **Left Navigation Rail (Compact, ~220 px, collapsible):**
   - **Tool Hub** *(Home grid of 5 core PDF tools)*
   - **Recents** *(Recently opened or processed PDFs)*
   - **Favorites** *(Starred PDFs for 1-click access)*
   - **Linked Folders** *(User-linked Windows directories such as `Documents` or `Downloads`, expandable into real subfolders with a `+ Link Folder` button)*
2. **Top Header Bar:**
   - Global **Instant Search Input** (`Ctrl+K` — searches filenames, metadata, and PDF text contents across all linked folders, displaying matched text snippets and page numbers).
   - Quick **`Open PDF...`** button (`Ctrl+O`) and global drag-and-drop dropzone anywhere on the window.
3. **Contextual Main Area:** Switches cleanly between the **Tool Hub**, **File Browser**, **Clean PDF Viewer**, or an **Active Tool Step Screen** (never stacking nested ribbons or multi-row toolbars).

### 3.2 View 1: iLovePDF-Style Tool Hub
A clean dashboard displaying **5 focused tool cards**:
1. **Merge PDF** — Combine multiple PDFs and mix/reorder pages into one file.
2. **Split PDF** — Extract custom page ranges, fixed intervals, or burst pages into separate PDFs.
3. **Compress PDF** — Reduce PDF file size (presets or **Target `< 2 MB`** mode) while keeping text sharp.
4. **Organize Pages** — Reorder, rotate, delete, or insert pages visually.
5. **Edit PDF** — Edit existing text in place, add text/images/signatures, annotate, and fill forms.

Clicking any card opens a focused workflow: pick file(s) from **Linked Folders / Recents** or drag-and-drop from Windows Explorer -> configure/edit visually -> preview & save safely.

### 3.3 View 2: Linked-Folder File Browser & Quick Preview
- **Center Pane (List or Thumbnail Grid toggle):** Shows PDFs in the selected linked folder (or `Recents` / `Favorites` / Search Results) with thumbnail, filename, page count, file size, last modified date, Star toggle, and an `🔒` badge if password-protected.
- **Real Filesystem Actions (Toolbar & Context Menu):**
  - `Open in Viewer` (double-click)
  - `Send to Tool ->` (`Merge`, `Split`, `Compress`, `Organize Pages`, `Edit PDF` — works on single or multi-selected PDFs!)
  - `New Subfolder`, `Rename`, `Move to Folder...`, `Delete to Recycle Bin`, `Show in File Explorer`
- **Right Pane (Collapsible Quick Preview):** Selecting a single PDF renders an instant crisp preview of Page 1 (with quick prev/next page stepper, basic metadata, and 1-click `View` / `Edit` / `Compress` buttons).

### 3.4 View 3: Clean PDF Viewer & Windows File Explorer `"Open With"`
- Launching the app via Windows File Explorer (`Open with -> LocalPDF` or double-clicking when set as default `.pdf` handler) passes the file path via CLI argument and opens **directly into the Clean PDF Viewer** (also handling second-instance activation cleanly if the app is already running).
- **Minimal Viewer Controls:**
  - Smooth continuous or single-page view, Zoom (`Fit Width`, `Fit Page`, `50%–400%`, `Ctrl+Wheel`), Page jumper, Collapsible **Page Thumbnails / Bookmarks** drawer, and **`Ctrl+F` In-Document Search** with highlighted matches.
  - Direct **Interactive Form Filling** (AcroForm text boxes, checkboxes, radio buttons, dropdowns work immediately while viewing, prompting to save if modified).
  - Top-right **Quick Handoff Strip:** 1-click buttons to jump the currently open PDF straight into **Edit**, **Organize Pages**, **Split**, or **Compress** without re-selecting the file.

---

## 4. Detailed Functional Specifications & Edge Cases

### 4.1 Local Indexing & Full-Text Search (SQLite FTS5)
- **What Is Indexed:** When a user links a folder, a lightweight background Rust worker scans `.pdf` files and populates a local SQLite database (`%LOCALAPPDATA%\LocalPDF\index.db`):
  - `files` table: canonical path, file size, `mtime`, quick header+footer hash (for move/rename detection), page count, PDF title/author, `is_encrypted`, `is_favorite`, `last_opened_at`.
  - `pages_fts` (`FTS5` virtual table with `unicode61 remove_diacritics 2`): extracted plain text per page (`file_id`, `page_number`, `body_text`).
- **Live Filesystem Sync:** `notify` monitors linked folders via Windows `ReadDirectoryChangesW` (debounced at 300 ms).
  - External create/modify -> re-indexes only the changed file (`mtime` + size delta check).
  - External rename/move within linked folders -> matches file fingerprint so `Favorites` and `Recents` entries follow the moved file automatically instead of breaking!
  - External delete -> purges `pages_fts` rows immediately.
- **Search Edge Cases:**
  - **Encrypted PDFs:** Indexed by filename and filesystem metadata only (`is_encrypted = 1`). Even after a user unlocks an encrypted PDF in memory during a session, its decrypted text is **never** written into the on-disk SQLite FTS5 index.
  - **Scanned / Image-Only PDFs:** Indexed by filename/metadata (`has_text_layer = 0`); zero background OCR CPU burn.
  - **Malformed / Zero-Byte Files:** Caught cleanly by the worker; listed in folder view with an `"Invalid PDF"` badge rather than crashing or stalling indexing.

---

### 4.2 Merge PDF & Organize Pages
- **Dual Granularity in Merge:**
  - **File View (Default):** Drag-and-drop file cards to order PDFs, inspect page counts, or specify a page subset per file (e.g., only pages `1–4` of File B).
  - **Page View (1-Click Expand):** Expands all queued PDFs into a color-coded visual **Page Thumbnail Grid** so individual pages from different PDFs can be interleaved, reordered, rotated (`90° CW`, `90° CCW`, `180°`), or deleted before merging.
- **Organize Pages Tool:** Opens directly into the full visual Page Thumbnail Grid for a single PDF (with buttons to `+ Insert PDF...` or `+ Insert Blank Page` at any cursor position, multi-select via `Click` / `Shift+Click` / `Ctrl+Click`, batch rotate, and delete).
- **Edge Cases Resolved:**
  - **Mixed Page Dimensions & Rotations:** Preserves each page's native `/MediaBox`, `/CropBox`, and `/Rotate` transformation so Portrait A4, Landscape Letter, and receipt scans coexist without clipping or stretching.
  - **Bookmarks / Outlines Preservation:** Top-level bookmarks from merged files (or surviving pages in Organize) are remapped to their new destination page indices; bookmarks pointing only to deleted pages are pruned cleanly.
  - **AcroForm Field Collisions:** If two merged PDFs both contain form fields with identical names (e.g., two copies of an invoice form both having `/T (CustomerName)`), field hierarchy names are automatically namespaced (`doc1_CustomerName`, `doc2_CustomerName`) so values in File 1 do not overwrite File 2!
  - **Preventing Empty PDFs:** Deleting *all* pages is disabled (at least 1 page must remain to produce a valid PDF).

---

### 4.3 Split PDF
- **Three Clean Split Modes:**
  1. **Custom Page Ranges:** Add one or more ranges (e.g., `1-3`, `5`, `8-12`) with live thumbnail highlighting. Includes a toggle:
     - *Save each range as a separate PDF file* (default), OR
     - *Merge all selected ranges into one extracted PDF file*.
  2. **Fixed Page Intervals:** Split every `N` pages (e.g., every `2` pages for multi-document batch scans).
  3. **Extract / Burst Pages:** Burst every page into individual 1-page PDFs (or extract visually clicked thumbnail pages).
- **Output Naming & Folder Hygiene:**
  - Single output file -> prompts Save As (default `<name>_p1-3.pdf`).
  - Multiple output files -> user picks destination folder; if generating **more than 3 files**, defaults (with visible toggle) to placing them neatly inside `<destination>\<name>_split\<name>_part01.pdf...` so the user's `Documents` or `Downloads` folder is never accidentally flooded with 40 loose files.
- **Edge Cases Resolved:**
  - Single-page PDFs show a friendly inline notice (`"This PDF only has 1 page and cannot be split"`).
  - Invalid syntax or out-of-range page numbers (e.g., `1-99` on a 12-page PDF, or reversed `8-3`) highlight immediately with clear inline validation before the Split button activates.
  - Bookmarks falling within an extracted page range are retained and re-indexed relative to Page 1 of that output slice.

---

### 4.4 Compress PDF (Including `< 2 MB` Portal Target Mode)
- **Compression Modes:**
  1. **High Quality:** Downsamples images above `220 DPI` -> `200 DPI`, JPEG quality `82`, lossless Flate recompression + duplicate stream deduplication.
  2. **Balanced *(Recommended)*:** Downsamples images above `160 DPI` -> `144 DPI`, JPEG quality `70`, strips `/Thumb` page previews & unreferenced objects, packs `/ObjStm` object streams.
  3. **Maximum Compression:** Downsamples images above `110 DPI` -> `96 DPI`, JPEG quality `52`, strips non-essential XMP metadata bloat & unused resources.
  4. **Target Max File Size (`< 2 MB` Quick Preset + Custom `MB` Input):**
     - Specifically designed for government, job, university, and banking upload portals!
     - **Portal Byte-Limit Edge Case:** Many web portals enforce `"2 MB"` as strict decimal `2,000,000 bytes` (`2 × 10⁶`), whereas Windows File Explorer displays binary `MiB` (`2,097,152 bytes` shows as `"2.00 MB"` in Explorer yet fails upload!). Therefore, a target of `X MB` enforces a strict ceiling of **`X × 990,000 bytes`** (e.g., **`<= 1,980,000 bytes`** for `2 MB`), guaranteeing acceptance on **both** decimal and binary portal validators.
     - **Adaptive Search Algorithm:** Runs a fast multi-step search across `(target_dpi, jpeg_quality)` tiers (`[180/80 -> 150/72 -> 130/65 -> 110/58 -> 96/50 -> 82/42]`) in memory, selecting the **highest visual quality candidate** whose final serialized byte count satisfies the ceiling.
- **Batch Processing & Visual Quality Verification:**
  - Supports compressing **1 or multiple PDFs** in a single batch run.
  - Before saving to disk, displays **Original Size -> Compressed Size (`-XX%`)** and an interactive **Side-by-Side Before / After Page Zoom Preview** so the user can visually confirm text and image sharpness (and switch preset if desired) before clicking Save.
- **Edge Cases Resolved:**
  - **Sharp Searchable Text Preserved:** Compression operates strictly on embedded raster image objects and PDF object streams—vector text, fonts, and line art are **never** rasterized into blurry bitmaps.
  - **Transparency (`/SMask`) Safety:** Images with alpha channels / soft masks keep their alpha mask intact (or recompress RGB + monochrome `/SMask` separately) so transparent logos and signatures never gain black boxes.
  - **Never Output a Larger File:** If a purely text-based or already-optimized PDF yields `compressed_bytes >= original_bytes`, the engine discards the re-encoded candidate, reports `"Already optimally compressed (0% reducible without losing quality)"`, and prevents saving a bloated file.
  - **Unreachable Target Size:** If a 45-page color scan cannot fit under `2 MB` even at the lowest legible tier (`82 DPI / Q42`), the UI clearly reports the smallest legible size achieved (e.g., `2.6 MB`), lets the user save it if helpful, and offers a 1-click **"Split into < 2 MB parts"** shortcut.

---

### 4.5 Edit PDF (Existing Text, New Content, Signatures, Annotations & Forms)

#### A. Editing or Replacing Existing Text on a Page
PDFs store positioned glyph runs (often with subsetted fonts containing only the original characters on the page) rather than reflowing paragraphs. The Editor handles this cleanly in three layers:
1. **Direct Content-Stream Span Editing (Primary Path for Digital PDFs):**
   - Entering `Edit Existing Text` mode highlights detected `FPDF_PAGEOBJ_TEXT` lines/spans on hover.
   - Clicking a text span opens an inline input aligned over the exact bounding box, pre-filled with the span's text and matched font size & color.
   - On commit, the engine updates the page's text object at its original `[a b c d e f]` transformation matrix and regenerates the page content stream (`FPDFPage_GenerateContent`).
2. **Smart Subset-Font Fallback:**
   - If the user types characters that already exist in the text object's embedded font, the original font resource is kept.
   - If the original font is a subset missing newly typed glyphs (e.g., `BCDFEE+Calibri-Bold`), the engine strips the 6-letter subset tag (`BCDFEE+`), resolves the matching local Windows font (`C:\Windows\Fonts\calibrib.ttf`) or bundled OFL metric-compatible fallback (*Carlito* for Calibri, *Liberation Sans* for Arial/Helvetica, *Liberation Serif* for Times), embeds only the needed TrueType subset via `FPDFText_LoadFont`, and writes the updated text object cleanly—preventing missing-glyph `.notdef` boxes (`□`).
3. **Cover-and-Replace Fallback (Scanned Pages & Non-Editable Vector/CID Runs):**
   - If a page has zero text objects (scanned image PDF), the Editor shows a subtle non-intrusive notice: *"Scanned image page — use Cover & Text to replace text over the scan."*
   - Drawing a **Cover & Text** box automatically samples the median background color around the selection border (e.g., white or off-white paper tint), places an opaque mask rectangle, and opens a styled text box directly on top. Users can also invoke this fallback manually on any stubborn stylized/outlined logo text.

#### B. Adding New Content & Visual E-Signatures
- **Add Text:** Place new text boxes anywhere; configure font family (system/bundled), font size, color, bold/italic, and alignment; drag to reposition.
- **Add Image:** Insert local `PNG`, `JPEG`, or `WebP` images; drag corners to resize (with aspect-ratio lock) or rotate.
- **Add Signature (Visual E-Signature Manager):**
  - **Draw:** Smooth variable-width Bezier ink pad (black, blue, or dark gray ink) using mouse, touchpad, or stylus.
  - **Type:** Type name and pick from 3 bundled offline cursive signature fonts (*Dancing Script*, *Great Vibes*, *Caveat*).
  - **Image:** Import a photo/scan of a handwritten signature on paper -> automatic local luminance thresholding removes the white/paper background into a crisp transparent signature stamp!
  - Saved locally in `%LOCALAPPDATA%\LocalPDF\signatures\` (up to e.g. 5 saved signatures/initials, deletable anytime) for 1-click placement across documents.

#### C. Core Markup Annotations & Interactive Form Filling
- **Core Markup:**
  - **Text Markup:** `Highlight` (yellow/green/blue/pink with multiply blend), `Underline`, `Strikethrough` (snaps cleanly to selectable text runs, or free-drag rectangle on scanned pages).
  - **Drawing & Notes:** `Freehand Pen`, `Shapes` (`Rectangle`, `Ellipse`, `Line`, `Arrow` with stroke color & thickness), and `Sticky Note` pop-up comments.
  - Written as standard PDF annotation objects (`fpdf_annot.h`) so annotations remain standards-compliant and visible/editable in Microsoft Edge, Adobe Reader, and Chrome.
- **Interactive PDF Form Filling (AcroForms):**
  - Supports clicking and filling standard AcroForm widgets: single/multi-line text fields, checkboxes, radio button groups, and combo/list dropdowns.
  - Regenerates widget appearance streams (`/AP`) on save so filled values display identically in every third-party PDF viewer (even viewers that ignore `/NeedAppearances`), plus an optional **"Flatten form fields on save"** checkbox when finalizing a form for submission.
- **Undo / Redo:** Full multi-step `Undo` (`Ctrl+Z`) and `Redo` (`Ctrl+Y`) history across all uncommitted edits during the session.

---

### 4.6 Encrypted & Restricted PDFs
- **Open-Password Encrypted PDFs:** Whenever an encrypted PDF is opened in the Viewer or added to Merge, Split, Compress, Organize, or Edit, a clean modal prompts for the password in memory:
  - Password bytes are wrapped in `Zeroizing<String>` (`zeroize` crate) and wiped from RAM as soon as the document handle closes—never logged or persisted to disk.
  - Wrong password shows a clear inline retry prompt without crashing batch selection.
- **Owner-Permission Restricted PDFs (No Open Password):** PDFs that open without a password but carry owner-restriction flags (`print-only` / `no-assemble`) are loaded cleanly; when saving edits/merges/compressions as a new output file, the output copy is saved cleanly without broken restriction headers.

---

### 4.7 Safe File Handling, Atomic Saves & Crash Recovery

1. **Default `"Save as Copy"` Policy:**
   - Every tool (`Merge`, `Split`, `Compress`, `Organize`, `Edit`) defaults its primary action to **`Save as Copy`** (`Ctrl+Shift+S` or primary `Save Copy` button), suggesting sensible collision-free names in the source folder (e.g., `invoice_edited.pdf`, `application_compressed.pdf`, `merged_documents.pdf`, auto-incrementing `(2)` if that copy name already exists).
2. **Explicit `"Replace Original"` Atomic Transaction (Available in Editor / Organize / Compress Single File):**
   When the user intentionally chooses `Replace Original` and confirms:
   - **Step 1 (Same-Volume Staging Write):** Serialize output to `<dir>\.<filename>.<uuid>.tmp` in the same folder as the original and call OS `fsync` (`File::sync_all()`).
   - **Step 2 (Integrity Verification):** Open the `.tmp` file with PDFium in read-only validation mode: verify valid PDF header/xref, `page_count == expected_pages` (`> 0`), and verify Page 1 loads without error. If verification fails, delete `.tmp`, abort, and leave the original 100% untouched.
   - **Step 3 (Windows File-Lock Pre-Check):** Attempt an exclusive write/share check on the original path. If locked by another Windows process (e.g., open in Microsoft Edge, Outlook preview, or Adobe Reader — `ERROR_SHARING_VIOLATION`), display a friendly prompt: *"This PDF is currently open in another app. Close it and click Retry, or click Save as Copy instead."*
   - **Step 4 (Recycle Bin Backup):** Send the existing original file to the **Windows Recycle Bin** via `trash::delete` (`IFileOperation`), making even an intentional overwrite 100% recoverable from Windows Recycle Bin.
   - **Step 5 (Atomic Finalize):** Rename `<dir>\.<filename>.<uuid>.tmp` -> `<dir>\<filename>`.
3. **Local Crash-Recovery Drafts (Editor):**
   - While editing a non-encrypted PDF, uncommitted overlay/page operations are auto-saved every 5 seconds as a lightweight operation journal in `%LOCALAPPDATA%\LocalPDF\recovery\<doc_hash>.json` (never touching the original PDF on disk).
   - On clean Save or Discard, the recovery journal is deleted. If the PC loses power or crashes mid-edit, reopening the app (or that PDF) offers a non-intrusive **"Restore unsaved edits?"** banner.
   - *(Privacy safeguard: Crash-recovery disk journals are disabled for password-protected PDFs so decrypted edits never hit disk unencrypted.)*

---

## 5. Local Data Storage, Security & Packaging

### 5.1 Local AppData Layout (`%LOCALAPPDATA%\LocalPDF\`)
```text
%LOCALAPPDATA%\LocalPDF\
├── settings.json        # Linked folder paths, theme (system/light/dark), default save dir preference
├── index.db             # SQLite database (file metadata, favorites, recents, FTS5 full-text index)
├── thumbnails\          # Cached page-1 WebP thumbnails keyed by (file_hash + mtime), auto-pruned >100 MB
├── signatures\          # User's saved local visual e-signatures (PNG/SVG strokes)
└── recovery\            # Ephemeral crash-recovery edit journals (empty after clean exit)
```
*(In Portable Mode, if a `portable.marker` file sits next to `LocalPDF.exe`, all state is stored in a local `.\data\` folder beside the executable instead of `%LOCALAPPDATA%`.)*

### 5.2 Strict Zero-Network & Security Posture
- **No Network Capability:** Zero HTTP/network client crates (`reqwest`, `ureq`, `hyper`, etc.) in `Cargo.toml`; zero `fetch` / external `<script>` / external `@import` font URLs in frontend code.
- **Hardened WebView2 CSP:** `default-src 'self'; img-src 'self' asset: http://asset.localhost blob: data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost;` (blocks all external internet origins at the browser engine level).
- **Tauri Auto-Updater Disabled:** No background update checks.

### 5.3 Windows Packaging & File Explorer Integration
- **Standard Windows Installer (NSIS `.exe` / `.msi` via Tauri Bundler):**
  - Registers optional `.pdf` `"Open With"` capability (`HKCU\Software\Classes\...` — per-user install requiring no risky system tampering) so users can right-click any PDF -> `Open with -> LocalPDF` or optionally choose it as their default Windows PDF app in Windows Settings.
- **Portable Build (`.zip`):**
  - Standalone folder (`LocalPDF.exe` + `pdfium.dll` + `portable.marker`) runnable without installation on any standard Windows 10/11 PC.

---

## 6. Project Structure & Implementation Plan

### 6.1 Planned Repository Layout
```text
localpdf-app/
├── .gitignore                          # Excludes node_modules/, dist/, src-tauri/target/, pdfium.dll, data/
├── SPEC.md
├── package.json
├── index.html
├── vite.config.ts
├── scripts/
│   └── setup-pdfium.ps1                # Fetches & SHA-256 verifies pinned pdfium.dll locally (keeps Git lean)
├── src/                                # React + TypeScript Frontend
│   ├── main.tsx
│   ├── App.tsx
│   ├── assets/fonts/                   # Bundled offline OFL fallback & signature fonts
│   ├── components/
│   │   ├── layout/                     # Left rail, global search bar, theme toggle
│   │   ├── hub/                        # 5 iLovePDF-style tool cards & file picker dropzone
│   │   ├── browser/                    # Linked-folder file list/grid, context menu, Quick Preview
│   │   ├── viewer/                     # Clean PDF canvas viewer, Ctrl+F search, AcroForm inputs
│   │   └── tools/
│   │       ├── MergeTool.tsx           # File cards + expandable page-thumbnail mixer
│   │       ├── SplitTool.tsx           # Range builder, interval & burst modes
│   │       ├── CompressTool.tsx        # 3 presets + <2MB Target mode + side-by-side zoom preview
│   │       ├── OrganizeTool.tsx        # Multi-select page grid (reorder, rotate, delete, insert)
│   │       └── EditTool.tsx            # Existing-text editor, text/image/signature overlays, markup
│   ├── stores/                         # Zustand state (library, active tool, undo/redo history)
│   └── lib/ipc.ts                      # Typed Tauri command & binary buffer wrappers
└── src-tauri/                          # Rust Native Backend
    ├── Cargo.toml
    ├── tauri.conf.json                 # Strict offline CSP, CLI file args, Windows file associations
    ├── resources/
    │   ├── pdfium.dll                  # Prebuilt BSD-3-Clause PDFium (win-x64, non-V8/non-XFA)
    │   └── fonts/                      # Bundled OFL TrueType fallback fonts for PDF embedding
    └── src/
        ├── main.rs
        ├── lib.rs
        ├── commands/                   # Tauri IPC handlers (library, viewer, merge, split, compress, edit)
        ├── pdf/
        │   ├── engine.rs               # Thread-safe PDFium wrapper, password unlock, page rendering
        │   ├── merge_split.rs          # Page assembly, rotation, bookmark remapping, form namespacing
        │   ├── compress.rs             # Image XObject DPI downsampler, <2MB optimizer, stream dedup
        │   ├── text_edit.rs            # FPDFPageObj existing-text replacement + TrueType subset fallback
        │   └── annotations_forms.rs    # Markup annotations, signatures, AcroForm value & /AP writer
        ├── index/
        │   ├── db.rs                   # SQLite schema + FTS5 full-text queries, favorites, recents
        │   └── watcher.rs              # Windows linked-folder scanner & ReadDirectoryChangesW sync
        └── fs_safe/
            ├── transaction.rs          # Temp write -> PDFium verify -> Lock check -> Recycle Bin swap
            └── explorer.rs             # Subfolder create, rename, move, Recycle Bin delete, Reveal
```

### 6.2 Git Repository & Version Control Strategy
- **Local Git Initialization:** Initialize a local Git repository (`git init -b main`) at the root of `localpdf-app/` (Git `2.56.0` is already installed on this PC).
- **Lean `.gitignore` Hygiene:** Exclude build & runtime artifacts (`node_modules/`, `dist/`, `src-tauri/target/`, `src-tauri/gen/`, `src-tauri/resources/pdfium.dll`, portable `data/`, `.env*`, and temporary test output PDFs) so the repository stays tiny and fast.
- **No Large Binaries in Git History:** Keep `pdfium.dll` (~5 MB) out of Git commits; instead, track `scripts/setup-pdfium.ps1` with a pinned release version and verified `SHA-256` checksum so any fresh clone can pull the exact binary deterministically during dev/build setup (while the final compiled Windows installer/portable `.zip` bundles `pdfium.dll` inside for 100% offline runtime execution).
- **Atomic Milestone Commits:** Create a clean baseline commit for `SPEC.md` + `.gitignore`, followed by focused, reviewable commits after each verified milestone (`feat:`, `fix:`, `test:`, `docs:`) so every stage can be inspected or rolled back safely.

### 6.3 Phased Build Milestones (Post-Approval)
0. **Milestone 0 — Git Baseline:** Initialize `git init -b main`, add `.gitignore`, and commit `SPEC.md` as the clean baseline checkpoint.
1. **Milestone 1 — Foundation & Offline Shell:** Scaffold Tauri v2 + React/Tailwind, add `scripts/setup-pdfium.ps1` & offline OFL fonts, lock down offline CSP, wire Light/Dark theme and `"Open With"` CLI argument routing.
2. **Milestone 2 — Linked-Folder Browser, SQLite FTS5 Search & Clean Viewer:** Build linked-folder indexer + live `notify` watcher, instant full-text search, filesystem actions (rename/move/new folder/Recycle Bin), Quick Preview pane, and high-DPI Clean PDF Viewer (`Ctrl+F`, bookmarks, password prompt).
3. **Milestone 3 — Safe File Transaction Layer + Merge, Organize & Split Tools:** Implement `Save as Copy` & `Replace Original` (atomic temp + PDFium verify + Windows Recycle Bin) and complete the **Merge**, **Organize Pages**, and **Split** Tool Hub workflows (preserving bookmarks & deduplicating form fields).
4. **Milestone 4 — Compress PDF (`3 Presets` + `< 2 MB` Portal Mode):** Implement image DPI/JPEG re-encoding, `/SMask` preservation, stream deduplication, `< 2 MB` (`<= 1,980,000 bytes`) adaptive optimizer, batch queue, and side-by-side visual quality preview.
5. **Milestone 5 — Edit PDF (Existing Text, Signatures, Markup & AcroForms):** Implement `FPDFPageObj` in-place existing-text editing with Windows/OFL subset-font fallback + Cover & Text fallback for scans, local visual e-signature pad (draw/type/transparent-image), core markup annotations, AcroForm filling, Undo/Redo, and crash-recovery drafts.
6. **Milestone 6 — End-to-End Verification & Windows Packaging:** Automated Rust unit/integration test suite covering encrypted PDFs, subset fonts, `< 2 MB` bounds, locked-file recovery, and Recycle Bin swaps, followed by Windows installer & portable `.exe` build verification.
