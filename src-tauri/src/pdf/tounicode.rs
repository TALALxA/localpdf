//! Repairs `/ToUnicode` character maps of embedded composite (`Type0`) fonts.
//!
//! Most Windows system fonts draw several characters with one shared glyph, for example the
//! regular hyphen `-` and the soft hyphen (U+00AD), or the regular space and the no-break space
//! (U+00A0). When PDFium embeds such a font with Unicode (CID) encoding, it writes overlapping
//! `/ToUnicode` entries for that shared glyph, and the look-alike character wins. Saved text then
//! reads back with invisible soft hyphens or no-break spaces, which breaks search and copy/paste.
//!
//! This pass finds character codes that have more than one mapping and keeps the plain printable
//! ASCII character when one is available. Well-formed maps have no duplicate codes and are left
//! untouched.

use lopdf::xref::XrefType;
use lopdf::{Document as LoDocument, Object, ObjectId};
use std::collections::BTreeMap;

/// One code -> Unicode mapping parsed from a `/ToUnicode` CMap.
struct ParsedCMap {
    /// Byte width of the source codes (2 for `Identity-H` fonts).
    code_width_bytes: usize,
    /// All candidate destinations per code, in the order they appear in the stream.
    mappings: BTreeMap<u32, Vec<Vec<u16>>>,
    /// Text preceding the first `beginbfchar` / `beginbfrange` block.
    prefix: String,
    /// Text following the last `endbfchar` / `endbfrange` block.
    suffix: String,
}

enum Token<'a> {
    Hex(&'a str),
    ArrayStart,
    ArrayEnd,
    Word(&'a str),
}

fn tokenize(src: &str) -> Vec<Token<'_>> {
    let bytes = src.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        if c.is_ascii_whitespace() {
            i += 1;
        } else if c == b'%' {
            while i < bytes.len() && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
        } else if c == b'<' && bytes.get(i + 1) != Some(&b'<') {
            let start = i + 1;
            let mut end = start;
            while end < bytes.len() && bytes[end] != b'>' {
                end += 1;
            }
            out.push(Token::Hex(&src[start..end.min(bytes.len())]));
            i = end + 1;
        } else if c == b'[' {
            out.push(Token::ArrayStart);
            i += 1;
        } else if c == b']' {
            out.push(Token::ArrayEnd);
            i += 1;
        } else {
            let start = i;
            while i < bytes.len()
                && !bytes[i].is_ascii_whitespace()
                && !matches!(bytes[i], b'<' | b'[' | b']' | b'%')
            {
                i += 1;
            }
            if i == start {
                i += 1;
            } else {
                out.push(Token::Word(&src[start..i]));
            }
        }
    }
    out
}

fn hex_digits(raw: &str) -> String {
    raw.chars().filter(|c| c.is_ascii_hexdigit()).collect()
}

fn parse_code(raw: &str) -> Option<(u32, usize)> {
    let digits = hex_digits(raw);
    if digits.is_empty() || digits.len() > 8 {
        return None;
    }
    let value = u32::from_str_radix(&digits, 16).ok()?;
    Some((value, digits.len().div_ceil(2)))
}

fn parse_utf16(raw: &str) -> Option<Vec<u16>> {
    let digits = hex_digits(raw);
    if digits.is_empty() || digits.len() % 4 != 0 {
        return None;
    }
    (0..digits.len())
        .step_by(4)
        .map(|i| u16::from_str_radix(&digits[i..i + 4], 16).ok())
        .collect()
}

fn find_first_block(text: &str) -> Option<usize> {
    let a = text.find("beginbfchar");
    let b = text.find("beginbfrange");
    let keyword_pos = match (a, b) {
        (Some(x), Some(y)) => x.min(y),
        (Some(x), None) | (None, Some(x)) => x,
        (None, None) => return None,
    };
    // Step back over the entry count (e.g. "100 beginbfchar") to the start of its line.
    let line_start = text[..keyword_pos].rfind(['\n', '\r']).map_or(0, |p| p + 1);
    Some(line_start)
}

fn find_last_block_end(text: &str) -> Option<usize> {
    let a = text.rfind("endbfchar").map(|p| p + "endbfchar".len());
    let b = text.rfind("endbfrange").map(|p| p + "endbfrange".len());
    a.max(b)
}

fn parse_cmap(text: &str) -> Option<ParsedCMap> {
    let body_start = find_first_block(text)?;
    let body_end = find_last_block_end(text)?;
    if body_end <= body_start {
        return None;
    }

    let tokens = tokenize(&text[body_start..body_end]);
    let mut mappings: BTreeMap<u32, Vec<Vec<u16>>> = BTreeMap::new();
    let mut code_width_bytes = 0usize;
    let mut i = 0usize;

    let record_width = |w: usize, current: &mut usize| {
        *current = (*current).max(w);
    };

    while i < tokens.len() {
        match tokens[i] {
            Token::Word("beginbfchar") => {
                i += 1;
                while i + 1 < tokens.len() {
                    if let Token::Word("endbfchar") = tokens[i] {
                        break;
                    }
                    let (Token::Hex(src), Token::Hex(dst)) = (&tokens[i], &tokens[i + 1]) else {
                        return None;
                    };
                    let (code, width) = parse_code(src)?;
                    record_width(width, &mut code_width_bytes);
                    let dest = parse_utf16(dst)?;
                    mappings.entry(code).or_default().push(dest);
                    i += 2;
                }
            }
            Token::Word("beginbfrange") => {
                i += 1;
                while i < tokens.len() {
                    if let Token::Word("endbfrange") = tokens[i] {
                        break;
                    }
                    let (Some(Token::Hex(lo)), Some(Token::Hex(hi))) = (tokens.get(i), tokens.get(i + 1))
                    else {
                        return None;
                    };
                    let (lo, width) = parse_code(lo)?;
                    let (hi, _) = parse_code(hi)?;
                    if hi < lo || hi - lo > 0xFFFF {
                        return None;
                    }
                    record_width(width, &mut code_width_bytes);
                    i += 2;
                    match tokens.get(i) {
                        Some(Token::Hex(dst)) => {
                            let base = parse_utf16(dst)?;
                            for (offset, code) in (lo..=hi).enumerate() {
                                let mut dest = base.clone();
                                if let Some(last) = dest.last_mut() {
                                    *last = last.wrapping_add(offset as u16);
                                }
                                mappings.entry(code).or_default().push(dest);
                            }
                            i += 1;
                        }
                        Some(Token::ArrayStart) => {
                            i += 1;
                            let mut code = lo;
                            while let Some(Token::Hex(dst)) = tokens.get(i) {
                                if code <= hi {
                                    mappings.entry(code).or_default().push(parse_utf16(dst)?);
                                }
                                code += 1;
                                i += 1;
                            }
                            let Some(Token::ArrayEnd) = tokens.get(i) else {
                                return None;
                            };
                            i += 1;
                        }
                        _ => return None,
                    }
                }
            }
            _ => {}
        }
        i += 1;
    }

    if mappings.is_empty() || code_width_bytes == 0 {
        return None;
    }

    Some(ParsedCMap {
        code_width_bytes,
        mappings,
        prefix: text[..body_start].to_string(),
        suffix: text[body_end..].to_string(),
    })
}

fn is_plain_ascii(dest: &[u16]) -> bool {
    dest.len() == 1 && (0x20..=0x7E).contains(&dest[0])
}

/// Picks the best destination for a code: plain printable ASCII wins over look-alike characters.
fn choose_destination(candidates: &[Vec<u16>]) -> &Vec<u16> {
    candidates
        .iter()
        .find(|d| is_plain_ascii(d))
        .unwrap_or_else(|| candidates.last().expect("non-empty candidates"))
}

fn has_conflicting_duplicates(parsed: &ParsedCMap) -> bool {
    parsed
        .mappings
        .values()
        .any(|c| c.len() > 1 && c.iter().any(|d| d != &c[0]))
}

fn rebuild_cmap(parsed: &ParsedCMap) -> String {
    let hex_width = parsed.code_width_bytes * 2;
    let entries: Vec<(u32, &Vec<u16>)> = parsed
        .mappings
        .iter()
        .map(|(code, c)| (*code, choose_destination(c)))
        .collect();

    let mut out = String::with_capacity(parsed.prefix.len() + entries.len() * 16 + parsed.suffix.len());
    out.push_str(&parsed.prefix);
    for chunk in entries.chunks(100) {
        out.push_str(&format!("{} beginbfchar\n", chunk.len()));
        for (code, dest) in chunk {
            let dest_hex: String = dest.iter().map(|u| format!("{u:04X}")).collect();
            out.push_str(&format!("<{code:0hex_width$X}> <{dest_hex}>\n"));
        }
        out.push_str("endbfchar\n");
    }
    out.push_str(parsed.suffix.trim_start_matches(['\r', '\n']));
    out
}

/// Returns a repaired CMap when the input contains conflicting duplicate mappings.
fn repair_cmap_text(text: &str) -> Option<String> {
    let parsed = parse_cmap(text)?;
    if !has_conflicting_duplicates(&parsed) {
        return None;
    }
    Some(rebuild_cmap(&parsed))
}

fn tounicode_stream_ids(doc: &LoDocument) -> Vec<ObjectId> {
    let mut ids: Vec<ObjectId> = doc
        .objects
        .values()
        .filter_map(|obj| obj.as_dict().ok())
        .filter(|d| {
            d.get(b"Type").and_then(Object::as_name).ok() == Some(b"Font".as_slice())
                && d.get(b"Subtype").and_then(Object::as_name).ok() == Some(b"Type0".as_slice())
        })
        .filter_map(|d| d.get(b"ToUnicode").and_then(Object::as_reference).ok())
        .collect();
    ids.sort_unstable();
    ids.dedup();
    ids
}

/// Repairs conflicting `/ToUnicode` entries in all composite fonts of `pdf_bytes`.
///
/// Returns `Ok(Some(bytes))` when at least one map was repaired, or `Ok(None)` when nothing
/// needed changing (the input should then be used as-is).
pub fn repair_tounicode_maps(pdf_bytes: &[u8]) -> Result<Option<Vec<u8>>, String> {
    let mut doc =
        LoDocument::load_mem(pdf_bytes).map_err(|e| format!("Failed reading PDF fonts: {e}"))?;

    let mut repaired_any = false;
    for sid in tounicode_stream_ids(&doc) {
        let Ok(Object::Stream(stream)) = doc.get_object_mut(sid) else {
            continue;
        };
        let content = if stream.dict.has(b"Filter") {
            match stream.decompressed_content() {
                Ok(c) => c,
                Err(_) => continue,
            }
        } else {
            stream.content.clone()
        };
        let text = String::from_utf8_lossy(&content);
        if let Some(fixed) = repair_cmap_text(&text) {
            stream.set_plain_content(fixed.into_bytes());
            let _ = stream.compress();
            repaired_any = true;
        }
    }

    if !repaired_any {
        return Ok(None);
    }

    doc.reference_table.cross_reference_type = XrefType::CrossReferenceTable;
    for stale_key in [
        b"Type".as_slice(),
        b"W".as_slice(),
        b"Index".as_slice(),
        b"Filter".as_slice(),
        b"DecodeParms".as_slice(),
        b"Length".as_slice(),
        b"Prev".as_slice(),
    ] {
        doc.trailer.remove(stale_key);
    }

    let mut out = Vec::with_capacity(pdf_bytes.len() + 1024);
    doc.save_to(&mut out)
        .map_err(|e| format!("Failed saving repaired PDF fonts: {e}"))?;
    Ok(Some(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEADER: &str = "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapName /Adobe-Identity-H def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n";
    const FOOTER: &str = "endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n";

    #[test]
    fn prefers_ascii_hyphen_and_space_over_shared_glyph_lookalikes() {
        let cmap = format!(
            "{HEADER}1 beginbfchar\n<0003> <0020>\nendbfchar\n2 beginbfrange\n<0003> <0004> [<00A0> <0021>]\n<0010> <0011> [<00AD> <002E>]\nendbfrange\n1 beginbfchar\n<0010> <002D>\nendbfchar\n{FOOTER}"
        );
        let fixed = repair_cmap_text(&cmap).expect("duplicates must be repaired");
        assert!(fixed.starts_with(HEADER));
        assert!(fixed.ends_with(FOOTER));
        assert!(fixed.contains("<0003> <0020>"));
        assert!(fixed.contains("<0004> <0021>"));
        assert!(fixed.contains("<0010> <002D>"));
        assert!(fixed.contains("<0011> <002E>"));
        assert!(!fixed.contains("00A0"));
        assert!(!fixed.contains("00AD"));
    }

    #[test]
    fn expands_incrementing_ranges_and_leaves_clean_maps_untouched() {
        let clean = format!(
            "{HEADER}1 beginbfrange\n<0024> <0026> <0041>\nendbfrange\n1 beginbfchar\n<0030> <20AC>\nendbfchar\n{FOOTER}"
        );
        assert!(repair_cmap_text(&clean).is_none());

        let parsed = parse_cmap(&clean).expect("parse");
        assert_eq!(parsed.mappings[&0x24], vec![vec![0x41]]);
        assert_eq!(parsed.mappings[&0x26], vec![vec![0x43]]);
        assert_eq!(parsed.mappings[&0x30], vec![vec![0x20AC]]);
    }
}
