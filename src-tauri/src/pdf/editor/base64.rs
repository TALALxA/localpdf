//! Minimal zero-dependency RFC 4648 Base64 helpers for local signatures and embedded overlay assets.

const B64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn encode_base64(input: &[u8]) -> String {
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(B64_ALPHABET[((triple >> 18) & 0x3F) as usize] as char);
        out.push(B64_ALPHABET[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_ALPHABET[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_ALPHABET[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut table = [255u8; 256];
    for (i, &ch) in B64_ALPHABET.iter().enumerate() {
        table[ch as usize] = i as u8;
    }

    let filtered: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace() && *b != b'=')
        .collect();

    let mut out = Vec::with_capacity((filtered.len() * 3) / 4);
    for chunk in filtered.chunks(4) {
        if chunk.len() < 2 {
            break;
        }
        let v0 = table[chunk[0] as usize];
        let v1 = table[chunk[1] as usize];
        if v0 == 255 || v1 == 255 {
            return Err("Invalid base64 character.".to_string());
        }
        out.push((v0 << 2) | (v1 >> 4));

        if chunk.len() > 2 {
            let v2 = table[chunk[2] as usize];
            if v2 == 255 {
                return Err("Invalid base64 character.".to_string());
            }
            out.push(((v1 & 0x0F) << 4) | (v2 >> 2));

            if chunk.len() > 3 {
                let v3 = table[chunk[3] as usize];
                if v3 == 255 {
                    return Err("Invalid base64 character.".to_string());
                }
                out.push(((v2 & 0x03) << 6) | v3);
            }
        }
    }
    Ok(out)
}
