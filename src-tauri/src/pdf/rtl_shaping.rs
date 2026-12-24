//! Pure-Rust Arabic contextual shaping (Unicode Presentation Forms-B + Lam-Alef ligatures)
//! and Bidirectional (BiDi) visual reordering for PDFium text rendering.
//!
//! PDFium draws glyph strings strictly left-to-right without OpenType shaping or BiDi layout.
//! Running `prepare_line_for_pdfium` before constructing `PdfPageTextObject` ensures Arabic
//! and mixed Arabic/English/numeric lines render connected and in proper visual order across
//! LocalPDF and external PDF viewers while preserving crisp vector text.

/// Result of preparing a single logical line of text for left-to-right PDFium drawing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShapedPdfLine {
    /// Visual left-to-right Unicode string ready for `PdfPageTextObject::new`.
    pub visual_text: String,
    /// `true` when the line's base paragraph direction is right-to-left (Arabic / Hebrew).
    pub is_rtl: bool,
}

/// Returns `true` if `s` contains any Arabic or Hebrew script characters.
pub fn contains_rtl_script(s: &str) -> bool {
    s.chars().any(is_strong_rtl_char)
}

/// Shapes Arabic letters into contextual Presentation Forms and reorders mixed RTL/LTR runs
/// into visual left-to-right order suitable for PDFium.
///
/// Pure LTR lines (no Arabic/Hebrew characters) take a zero-allocation-logic fast path and
/// are returned unmodified with `is_rtl: false`.
pub fn prepare_line_for_pdfium(logical_line: &str) -> ShapedPdfLine {
    if !contains_rtl_script(logical_line) {
        return ShapedPdfLine {
            visual_text: logical_line.to_string(),
            is_rtl: false,
        };
    }

    let base_rtl = detect_base_is_rtl(logical_line);
    let shaped = shape_arabic_logical(logical_line);
    let visual = reorder_bidi_visual(&shaped, base_rtl);

    ShapedPdfLine {
        visual_text: visual,
        is_rtl: base_rtl,
    }
}

/// Determines the paragraph/line base direction from the first strong directional character.
fn detect_base_is_rtl(s: &str) -> bool {
    for c in s.chars() {
        if is_strong_rtl_char(c) {
            return true;
        }
        if is_strong_ltr_char(c) {
            return false;
        }
    }
    false
}

fn is_strong_rtl_char(c: char) -> bool {
    let u = c as u32;
    matches!(
        u,
        0x0590..=0x05FF // Hebrew
        | 0x0600..=0x065F // Arabic (excluding Arabic-Indic digits handled separately in BiDi)
        | 0x066E..=0x06EF // Arabic letters & extensions
        | 0x06FA..=0x06FF // Arabic signs
        | 0x0750..=0x077F // Arabic Supplement
        | 0x08A0..=0x08FF // Arabic Extended-A
        | 0xFB50..=0xFDFF // Arabic Presentation Forms-A
        | 0xFE70..=0xFEFF // Arabic Presentation Forms-B
    ) && !is_transparent_combining(c)
        && !is_arabic_punctuation(c)
}

fn is_arabic_punctuation(c: char) -> bool {
    matches!(c, '\u{060C}' | '\u{061B}' | '\u{061F}' | '\u{066A}' | '\u{066B}' | '\u{066C}')
}

fn is_strong_ltr_char(c: char) -> bool {
    if c.is_ascii_alphabetic() {
        return true;
    }
    let u = c as u32;
    if is_transparent_combining(c) || is_strong_rtl_char(c) || is_arabic_indic_digit(c) {
        return false;
    }
    // Non-RTL alphabetic scripts (Latin Extended, Greek, Cyrillic, CJK, etc.)
    c.is_alphabetic()
        && !matches!(
            u,
            0x0590..=0x06FF | 0x0750..=0x077F | 0x08A0..=0x08FF | 0xFB50..=0xFEFF
        )
}

fn is_arabic_indic_digit(c: char) -> bool {
    matches!(c as u32, 0x0660..=0x0669 | 0x06F0..=0x06F9)
}

fn is_transparent_combining(c: char) -> bool {
    matches!(
        c as u32,
        0x0300..=0x036F // Combining Diacritical Marks
        | 0x0610..=0x061A // Arabic honorifics
        | 0x064B..=0x065F // Arabic harakat / tashkeel
        | 0x0670 // Arabic superscript alef
        | 0x06D6..=0x06DC // Arabic small high marks
        | 0x06DF..=0x06E4 // Arabic small high marks
        | 0x06E7..=0x06E8 // Arabic small high yeh/noon
        | 0x06EA..=0x06ED // Arabic empty centre / low meem
    )
}

// ============================================================================
// Arabic Contextual Shaping (Presentation Forms-B + Lam-Alef Ligatures)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JoinType {
    /// Connects to both previous (right) and next (left) letters.
    Dual,
    /// Connects only to the previous (right) letter.
    Right,
    /// Tatweel / Kashida (`U+0640`): joins both sides without changing codepoint.
    JoinCausing,
    /// Transparent combining diacritic — skipped when checking neighbors.
    Transparent,
    /// Does not connect to either side.
    NonJoining,
}

#[derive(Debug, Clone, Copy)]
struct ArabicForms {
    isolated: char,
    final_form: char,
    initial: Option<char>,
    medial: Option<char>,
}

fn arabic_forms(c: char) -> Option<ArabicForms> {
    let (iso, fin, ini, med) = match c {
        '\u{0621}' => ('\u{FE80}', '\u{FE80}', None, None), // ء
        '\u{0622}' => ('\u{FE81}', '\u{FE82}', None, None), // آ
        '\u{0623}' => ('\u{FE83}', '\u{FE84}', None, None), // أ
        '\u{0624}' => ('\u{FE85}', '\u{FE86}', None, None), // ؤ
        '\u{0625}' => ('\u{FE87}', '\u{FE88}', None, None), // إ
        '\u{0626}' => ('\u{FE89}', '\u{FE8A}', Some('\u{FE8B}'), Some('\u{FE8C}')), // ئ
        '\u{0627}' => ('\u{FE8D}', '\u{FE8E}', None, None), // ا
        '\u{0628}' => ('\u{FE8F}', '\u{FE90}', Some('\u{FE91}'), Some('\u{FE92}')), // ب
        '\u{0629}' => ('\u{FE93}', '\u{FE94}', None, None), // ة
        '\u{062A}' => ('\u{FE95}', '\u{FE96}', Some('\u{FE97}'), Some('\u{FE98}')), // ت
        '\u{062B}' => ('\u{FE99}', '\u{FE9A}', Some('\u{FE9B}'), Some('\u{FE9C}')), // ث
        '\u{062C}' => ('\u{FE9D}', '\u{FE9E}', Some('\u{FE9F}'), Some('\u{FEA0}')), // ج
        '\u{062D}' => ('\u{FEA1}', '\u{FEA2}', Some('\u{FEA3}'), Some('\u{FEA4}')), // ح
        '\u{062E}' => ('\u{FEA5}', '\u{FEA6}', Some('\u{FEA7}'), Some('\u{FEA8}')), // خ
        '\u{062F}' => ('\u{FEA9}', '\u{FEAA}', None, None), // د
        '\u{0630}' => ('\u{FEAB}', '\u{FEAC}', None, None), // ذ
        '\u{0631}' => ('\u{FEAD}', '\u{FEAE}', None, None), // ر
        '\u{0632}' => ('\u{FEAF}', '\u{FEB0}', None, None), // ز
        '\u{0633}' => ('\u{FEB1}', '\u{FEB2}', Some('\u{FEB3}'), Some('\u{FEB4}')), // س
        '\u{0634}' => ('\u{FEB5}', '\u{FEB6}', Some('\u{FEB7}'), Some('\u{FEB8}')), // ش
        '\u{0635}' => ('\u{FEB9}', '\u{FEBA}', Some('\u{FEBB}'), Some('\u{FEBC}')), // ص
        '\u{0636}' => ('\u{FEBD}', '\u{FEBE}', Some('\u{FEBF}'), Some('\u{FEC0}')), // ض
        '\u{0637}' => ('\u{FEC1}', '\u{FEC2}', Some('\u{FEC3}'), Some('\u{FEC4}')), // ط
        '\u{0638}' => ('\u{FEC5}', '\u{FEC6}', Some('\u{FEC7}'), Some('\u{FEC8}')), // ظ
        '\u{0639}' => ('\u{FEC9}', '\u{FECA}', Some('\u{FECB}'), Some('\u{FECC}')), // ع
        '\u{063A}' => ('\u{FECD}', '\u{FECE}', Some('\u{FECF}'), Some('\u{FED0}')), // غ
        '\u{0641}' => ('\u{FED1}', '\u{FED2}', Some('\u{FED3}'), Some('\u{FED4}')), // ف
        '\u{0642}' => ('\u{FED5}', '\u{FED6}', Some('\u{FED7}'), Some('\u{FED8}')), // ق
        '\u{0643}' => ('\u{FED9}', '\u{FEDA}', Some('\u{FEDB}'), Some('\u{FEDC}')), // ك
        '\u{0644}' => ('\u{FEDD}', '\u{FEDE}', Some('\u{FEDF}'), Some('\u{FEE0}')), // ل
        '\u{0645}' => ('\u{FEE1}', '\u{FEE2}', Some('\u{FEE3}'), Some('\u{FEE4}')), // م
        '\u{0646}' => ('\u{FEE5}', '\u{FEE6}', Some('\u{FEE7}'), Some('\u{FEE8}')), // ن
        '\u{0647}' => ('\u{FEE9}', '\u{FEEA}', Some('\u{FEEB}'), Some('\u{FEEC}')), // ه
        '\u{0648}' => ('\u{FEED}', '\u{FEEE}', None, None), // و
        '\u{0649}' => ('\u{FEEF}', '\u{FEF0}', None, None), // ى
        '\u{064A}' => ('\u{FEF1}', '\u{FEF2}', Some('\u{FEF3}'), Some('\u{FEF4}')), // ي
        // Common Persian / Urdu / Kurdish letters present in Windows system fonts
        '\u{0679}' => ('\u{FB66}', '\u{FB67}', Some('\u{FB68}'), Some('\u{FB69}')), // ٹ (Urdu Tteh)
        '\u{067E}' => ('\u{FB56}', '\u{FB57}', Some('\u{FB58}'), Some('\u{FB59}')), // پ
        '\u{0686}' => ('\u{FB7A}', '\u{FB7B}', Some('\u{FB7C}'), Some('\u{FB7D}')), // چ
        '\u{0688}' => ('\u{FB88}', '\u{FB89}', None, None),                         // ڈ (Urdu Ddal)
        '\u{0691}' => ('\u{FB8C}', '\u{FB8D}', None, None),                         // ڑ (Urdu Rreh)
        '\u{0698}' => ('\u{FB8A}', '\u{FB8B}', None, None),                         // ژ
        '\u{06A4}' => ('\u{FB6A}', '\u{FB6B}', Some('\u{FB6C}'), Some('\u{FB6D}')), // ڤ (Veh)
        '\u{06A9}' => ('\u{FB8E}', '\u{FB8F}', Some('\u{FB90}'), Some('\u{FB91}')), // ک
        '\u{06AF}' => ('\u{FB92}', '\u{FB93}', Some('\u{FB94}'), Some('\u{FB95}')), // گ
        '\u{06BA}' => ('\u{FB9E}', '\u{FB9F}', None, None),                         // ں (Urdu Noon Ghunna)
        '\u{06BE}' => ('\u{FBAA}', '\u{FBAB}', Some('\u{FBAC}'), Some('\u{FBAD}')), // ھ (Urdu Doachashmee Heh)
        '\u{06C1}' => ('\u{FBA6}', '\u{FBA7}', Some('\u{FBA8}'), Some('\u{FBA9}')), // ہ (Urdu Heh Goal)
        '\u{06CC}' => ('\u{FBFC}', '\u{FBFD}', Some('\u{FBFE}'), Some('\u{FBFF}')), // ی
        '\u{06D2}' => ('\u{FBAE}', '\u{FBAF}', None, None),                         // ے (Urdu Yeh Barree)
        '\u{06D5}' => ('\u{FEE9}', '\u{FEEA}', None, None),                         // ە (Kurdish Ae)
        _ => return None,
    };
    Some(ArabicForms {
        isolated: iso,
        final_form: fin,
        initial: ini,
        medial: med,
    })
}

fn lam_alef_ligature(alef: char, joined_right: bool) -> Option<char> {
    match (alef, joined_right) {
        ('\u{0622}', false) => Some('\u{FEF5}'), // ﻵ isolated
        ('\u{0622}', true) => Some('\u{FEF6}'),  // ﻶ final
        ('\u{0623}', false) => Some('\u{FEF7}'), // ﻷ isolated
        ('\u{0623}', true) => Some('\u{FEF8}'),  // ﻸ final
        ('\u{0625}', false) => Some('\u{FEF9}'), // ﻹ isolated
        ('\u{0625}', true) => Some('\u{FEFA}'),  // ﻺ final
        ('\u{0627}', false) => Some('\u{FEFB}'), // ﻻ isolated
        ('\u{0627}', true) => Some('\u{FEFC}'),  // ﻼ final
        _ => None,
    }
}

fn char_join_type(c: char) -> JoinType {
    if is_transparent_combining(c) {
        return JoinType::Transparent;
    }
    if c == '\u{0640}' {
        return JoinType::JoinCausing;
    }
    if c == '\u{0621}' {
        return JoinType::NonJoining;
    }
    match arabic_forms(c) {
        Some(f) if f.initial.is_some() => JoinType::Dual,
        Some(_) => JoinType::Right,
        None => JoinType::NonJoining,
    }
}

fn next_non_transparent_joins_right(chars: &[char], start_idx: usize) -> bool {
    for &c in &chars[start_idx..] {
        match char_join_type(c) {
            JoinType::Transparent => continue,
            JoinType::Dual | JoinType::Right | JoinType::JoinCausing => return true,
            JoinType::NonJoining => return false,
        }
    }
    false
}

/// Converts logical-order Arabic letters into their contextual Unicode Presentation Forms
/// (and Lam-Alef ligatures), keeping logical character order intact for the BiDi pass.
fn shape_arabic_logical(logical: &str) -> String {
    let chars: Vec<char> = logical.chars().collect();
    let mut out = String::with_capacity(logical.len() * 2);
    let mut prev_joins_left = false;
    let mut i = 0;

    while i < chars.len() {
        let c = chars[i];

        // Transparent diacritics pass through without changing `prev_joins_left`
        if is_transparent_combining(c) {
            out.push(c);
            i += 1;
            continue;
        }

        // Check Lam (`ل`) + optional transparent marks + Alef variant ligature
        if c == '\u{0644}' {
            let mut j = i + 1;
            while j < chars.len() && is_transparent_combining(chars[j]) {
                j += 1;
            }
            if j < chars.len() {
                if let Some(lig) = lam_alef_ligature(chars[j], prev_joins_left) {
                    out.push(lig);
                    // Preserve any diacritics that sat between Lam and Alef
                    for &mark in &chars[(i + 1)..j] {
                        out.push(mark);
                    }
                    prev_joins_left = false;
                    i = j + 1;
                    continue;
                }
            }
        }

        if c == '\u{0640}' {
            out.push(c);
            prev_joins_left = true;
            i += 1;
            continue;
        }

        if let Some(forms) = arabic_forms(c) {
            let jt = char_join_type(c);
            let join_right = prev_joins_left && matches!(jt, JoinType::Dual | JoinType::Right);
            let join_left =
                matches!(jt, JoinType::Dual) && next_non_transparent_joins_right(&chars, i + 1);

            let shaped_char = match (join_right, join_left) {
                (true, true) => forms.medial.unwrap_or(forms.final_form),
                (false, true) => forms.initial.unwrap_or(forms.isolated),
                (true, false) => forms.final_form,
                (false, false) => forms.isolated,
            };
            out.push(shaped_char);
            prev_joins_left = matches!(jt, JoinType::Dual);
        } else {
            out.push(c);
            prev_joins_left = false;
        }

        i += 1;
    }

    out
}

// ============================================================================
// Bidirectional (BiDi) Visual Reordering (UAX #9 Run Resolution & L2 Reorder)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BidiClass {
    L,
    R,
    EN,
    AN,
    ES,
    ET,
    CS,
    ON,
    WS,
}

fn classify_bidi(c: char) -> BidiClass {
    if c.is_ascii_digit() {
        return BidiClass::EN;
    }
    if is_arabic_indic_digit(c) {
        return BidiClass::AN;
    }
    if is_strong_rtl_char(c) {
        return BidiClass::R;
    }
    if is_strong_ltr_char(c) {
        return BidiClass::L;
    }
    match c {
        '+' | '-' | '\u{2212}' => BidiClass::ES,
        '%' | '$' | '€' | '£' | '¥' | '#' | '°' | '\u{066A}' => BidiClass::ET,
        ',' | '.' | ':' | '/' | '\u{060C}' | '\u{066B}' | '\u{066C}' => BidiClass::CS,
        c if c.is_whitespace() => BidiClass::WS,
        _ => BidiClass::ON,
    }
}

fn mirror_bracket(c: char) -> char {
    match c {
        '(' => ')',
        ')' => '(',
        '[' => ']',
        ']' => '[',
        '{' => '}',
        '}' => '{',
        '<' => '>',
        '>' => '<',
        '«' => '»',
        '»' => '«',
        '‹' => '›',
        '›' => '‹',
        _ => c,
    }
}

fn matching_closing_bracket(open: char) -> Option<char> {
    match open {
        '(' => Some(')'),
        '[' => Some(']'),
        '{' => Some('}'),
        '«' => Some('»'),
        '‹' => Some('›'),
        _ => None,
    }
}

fn is_closing_bracket(c: char) -> bool {
    matches!(c, ')' | ']' | '}' | '»' | '›')
}

/// Applies UAX #9 Rule N0 paired-bracket resolution so matching brackets always resolve
/// together with consistent directionality in mixed RTL/LTR lines.
fn resolve_paired_brackets_n0(clusters: &mut [BidiCluster], base_strong: BidiClass) {
    let mut stack: Vec<(usize, char)> = Vec::new();
    let mut pairs: Vec<(usize, usize)> = Vec::new();

    for (idx, c) in clusters.iter().enumerate() {
        if let Some(expected_close) = matching_closing_bracket(c.base) {
            stack.push((idx, expected_close));
        } else if is_closing_bracket(c.base) {
            if let Some(pos) = stack.iter().rposition(|&(_, close)| close == c.base) {
                let (open_idx, _) = stack[pos];
                stack.truncate(pos);
                pairs.push((open_idx, idx));
            }
        }
    }

    // Process pairs in order of opening bracket index
    pairs.sort_by_key(|&(open_idx, _)| open_idx);

    let opp_strong = if base_strong == BidiClass::R {
        BidiClass::L
    } else {
        BidiClass::R
    };

    for (open_idx, close_idx) in pairs {
        let mut found_base = false;
        let mut found_opp = false;
        for item in &clusters[(open_idx + 1)..close_idx] {
            match item.resolved {
                c if c == base_strong => {
                    found_base = true;
                    break;
                }
                c if c == opp_strong => {
                    found_opp = true;
                }
                _ => {}
            }
        }

        let resolved_dir = if found_base {
            base_strong
        } else if found_opp {
            let prev_strong = clusters[..open_idx]
                .iter()
                .rev()
                .map(|c| c.resolved)
                .find(|&cls| cls == BidiClass::L || cls == BidiClass::R)
                .unwrap_or(base_strong);
            if prev_strong == opp_strong {
                opp_strong
            } else {
                base_strong
            }
        } else {
            // No strong directional characters inside the brackets (e.g. `(2026)`) -> base direction
            base_strong
        };

        clusters[open_idx].resolved = resolved_dir;
        clusters[close_idx].resolved = resolved_dir;
    }
}

/// Groups base characters with their trailing combining marks so reversing RTL runs
/// never detaches or flips a diacritic ahead of its base glyph.
struct BidiCluster {
    base: char,
    marks: Vec<char>,
    orig_class: BidiClass,
    resolved: BidiClass,
    level: u8,
}

fn reorder_bidi_visual(shaped_logical: &str, base_rtl: bool) -> String {
    let mut clusters: Vec<BidiCluster> = Vec::new();
    for c in shaped_logical.chars() {
        if is_transparent_combining(c) {
            if let Some(last) = clusters.last_mut() {
                last.marks.push(c);
                continue;
            }
        }
        let cls = classify_bidi(c);
        clusters.push(BidiCluster {
            base: c,
            marks: Vec::new(),
            orig_class: cls,
            resolved: cls,
            level: 0,
        });
    }

    if clusters.is_empty() {
        return String::new();
    }

    let n = clusters.len();
    let base_strong = if base_rtl { BidiClass::R } else { BidiClass::L };
    let base_level: u8 = if base_rtl { 1 } else { 0 };

    // W4: Single ES between two EN -> EN; single CS between two EN or two AN -> EN/AN
    for i in 1..n.saturating_sub(1) {
        let prev = clusters[i - 1].resolved;
        let next = clusters[i + 1].resolved;
        match clusters[i].resolved {
            BidiClass::ES if prev == BidiClass::EN && next == BidiClass::EN => {
                clusters[i].resolved = BidiClass::EN;
            }
            BidiClass::ES if prev == BidiClass::AN && next == BidiClass::AN => {
                clusters[i].resolved = BidiClass::AN;
            }
            BidiClass::CS if prev == BidiClass::EN && next == BidiClass::EN => {
                clusters[i].resolved = BidiClass::EN;
            }
            BidiClass::CS if prev == BidiClass::AN && next == BidiClass::AN => {
                clusters[i].resolved = BidiClass::AN;
            }
            _ => {}
        }
    }

    // W5: Sequences of ET adjacent to EN become EN (e.g., `50%`, `$100`)
    let mut i = 0;
    while i < n {
        if clusters[i].resolved == BidiClass::ET {
            let start = i;
            while i < n && clusters[i].resolved == BidiClass::ET {
                i += 1;
            }
            let left_en = start > 0 && clusters[start - 1].resolved == BidiClass::EN;
            let right_en = i < n && clusters[i].resolved == BidiClass::EN;
            if left_en || right_en {
                for item in &mut clusters[start..i] {
                    item.resolved = BidiClass::EN;
                }
            }
        } else {
            i += 1;
        }
    }

    // W6: Remaining separators and terminators become neutral (ON)
    for item in &mut clusters {
        if matches!(item.resolved, BidiClass::ES | BidiClass::ET | BidiClass::CS) {
            item.resolved = BidiClass::ON;
        }
    }

    // W7: EN whose last preceding strong character is L becomes L
    let mut last_strong = base_strong;
    for item in &mut clusters {
        match item.resolved {
            BidiClass::L | BidiClass::R => last_strong = item.resolved,
            BidiClass::EN if last_strong == BidiClass::L => {
                item.resolved = BidiClass::L;
            }
            _ => {}
        }
    }

    // N0: Resolve paired brackets before general neutral resolution
    resolve_paired_brackets_n0(&mut clusters, base_strong);

    // N1 / N2: Resolve neutral runs (ON / WS)
    let neutral_boundary = |cls: BidiClass| -> BidiClass {
        match cls {
            BidiClass::L => BidiClass::L,
            BidiClass::R | BidiClass::EN | BidiClass::AN => BidiClass::R,
            _ => base_strong,
        }
    };

    let mut idx = 0;
    while idx < n {
        if matches!(clusters[idx].resolved, BidiClass::ON | BidiClass::WS) {
            let start = idx;
            while idx < n && matches!(clusters[idx].resolved, BidiClass::ON | BidiClass::WS) {
                idx += 1;
            }
            let left_dir = if start > 0 {
                neutral_boundary(clusters[start - 1].resolved)
            } else {
                base_strong
            };
            let right_dir = if idx < n {
                neutral_boundary(clusters[idx].resolved)
            } else {
                base_strong
            };
            let fill = if left_dir == right_dir {
                left_dir
            } else {
                base_strong
            };
            for item in &mut clusters[start..idx] {
                item.resolved = fill;
            }
        } else {
            idx += 1;
        }
    }

    // I1 / I2: Assign embedding levels
    for item in &mut clusters {
        item.level = if base_level == 0 {
            match item.resolved {
                BidiClass::L => 0,
                BidiClass::R => 1,
                BidiClass::EN | BidiClass::AN => 2,
                _ => 0,
            }
        } else {
            match item.resolved {
                BidiClass::R => 1,
                BidiClass::L | BidiClass::EN | BidiClass::AN => 2,
                _ => 1,
            }
        };
    }

    // L1: Reset trailing whitespace to base level
    for item in clusters.iter_mut().rev() {
        if item.orig_class == BidiClass::WS {
            item.level = base_level;
        } else {
            break;
        }
    }

    // L4: Mirror paired brackets in RTL (odd-level) runs
    for item in &mut clusters {
        if item.level % 2 == 1 {
            item.base = mirror_bracket(item.base);
        }
    }

    // L2: Reverse contiguous runs from max_level down to 1
    let max_level = clusters.iter().map(|c| c.level).max().unwrap_or(0);
    for lvl in (1..=max_level).rev() {
        let mut pos = 0;
        while pos < n {
            if clusters[pos].level >= lvl {
                let start = pos;
                while pos < n && clusters[pos].level >= lvl {
                    pos += 1;
                }
                clusters[start..pos].reverse();
            } else {
                pos += 1;
            }
        }
    }

    let mut result = String::with_capacity(shaped_logical.len());
    for cluster in clusters {
        result.push(cluster.base);
        for m in cluster.marks {
            result.push(m);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaves_pure_english_untouched() {
        let res = prepare_line_for_pdfium("Invoice #2026 - Paid (100%)");
        assert!(!res.is_rtl);
        assert_eq!(res.visual_text, "Invoice #2026 - Paid (100%)");
    }

    #[test]
    fn shapes_arabic_letters_and_reverses_for_rtl_drawing() {
        // "مرحبا": م (init FEE3) + ر (final FEAE) + ح (init FEA3) + ب (med FE92) + ا (final FE8E)
        let res = prepare_line_for_pdfium("مرحبا");
        assert!(res.is_rtl);
        let expected: String = ['\u{FE8E}', '\u{FE92}', '\u{FEA3}', '\u{FEAE}', '\u{FEE3}']
            .into_iter()
            .collect();
        assert_eq!(res.visual_text, expected);
    }

    #[test]
    fn shapes_lam_alef_ligatures_isolated_and_final() {
        // "سلام": س (init FEB3) + لا (final FEFC) + م (isolated FEE1)
        let res = prepare_line_for_pdfium("سلام");
        assert!(res.is_rtl);
        let expected: String = ['\u{FEE1}', '\u{FEFC}', '\u{FEB3}'].into_iter().collect();
        assert_eq!(res.visual_text, expected);

        // "الأكاديمي": ا (iso FE8D) + لأ (iso FEF7) + ك (init FEDB) + ا (fin FE8E) + د (iso FEA9) + ي (init FEF3) + م (med FEE4) + ي (fin FEF2)
        let res2 = prepare_line_for_pdfium("الأكاديمي");
        assert!(res2.is_rtl);
        assert!(
            res2.visual_text.contains('\u{FEF7}'),
            "Expected isolated Lam-Alef-Hamza ligature U+FEF7"
        );
    }

    #[test]
    fn preserves_ltr_numbers_and_english_inside_arabic_line() {
        let res = prepare_line_for_pdfium("تقرير LocalPDF 2026/2027");
        assert!(res.is_rtl);
        assert!(
            res.visual_text.starts_with("LocalPDF 2026/2027 "),
            "Expected LTR run on left edge in visual order, got {:?}",
            res.visual_text
        );
    }

    #[test]
    fn preserves_arabic_indic_digits_left_to_right() {
        let res = prepare_line_for_pdfium("العام ٢٠٢٦/٢٠٢٧");
        assert!(res.is_rtl);
        assert!(
            res.visual_text.starts_with("٢٠٢٦/٢٠٢٧ "),
            "Expected Arabic-Indic year run to remain LTR on visual left, got {:?}",
            res.visual_text
        );
    }

    #[test]
    fn mirrors_brackets_in_rtl_and_keeps_ltr_base_for_english_first_lines() {
        let rtl = prepare_line_for_pdfium("جامعة (2026)");
        assert!(rtl.is_rtl);
        assert!(
            rtl.visual_text.starts_with("(2026) "),
            "Expected mirrored parens wrapping 2026 on left, got {:?}",
            rtl.visual_text
        );

        let ltr = prepare_line_for_pdfium("University: مرحبا (2026)");
        assert!(!ltr.is_rtl);
        assert!(ltr.visual_text.starts_with("University: "));
        assert!(ltr.visual_text.ends_with(" (2026)"));

        let rtl_eng_paren = prepare_line_for_pdfium("جامعة (LocalPDF)");
        assert!(rtl_eng_paren.is_rtl);
        assert!(
            rtl_eng_paren.visual_text.starts_with("(LocalPDF) "),
            "Expected RTL parens wrapping LocalPDF on visual left, got {:?}",
            rtl_eng_paren.visual_text
        );
    }

    #[test]
    fn keeps_combining_diacritic_attached_after_its_base_glyph_on_reversal() {
        // "جامعيّ": shadda U+0651 follows final yeh U+FEF2 even after RTL reversal
        let res = prepare_line_for_pdfium("جامعي\u{0651}");
        assert!(res.is_rtl);
        let chars: Vec<char> = res.visual_text.chars().collect();
        assert_eq!(chars[0], '\u{FEF2}');
        assert_eq!(chars[1], '\u{0651}');
    }
}
