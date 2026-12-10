//! UTF-8 byte offsets (internal) to and from UTF-16 code units (LSP).
//!
//! An ASCII file (all but 38 of the 1,497 corpus files) needs no table: offsets
//! are equal. Otherwise one entry per non-ASCII character records where it
//! starts and ends in both units; conversion is a binary search. An offset
//! inside a character (the middle of a surrogate pair) maps to its start.

// Lengths are below 2^32 and the running difference between the two units
// never exceeds a length, so these casts cannot lose a sign.
#![allow(clippy::cast_possible_wrap, clippy::cast_sign_loss)]

#[derive(Default, Clone)]
/// Converts offsets between UTF-8 bytes and UTF-16 code units for one text.
pub struct Utf16Map {
    /// (byte start, utf16 start, byte end, utf16 end) per non-ASCII character.
    points: Vec<[u32; 4]>,
    len_bytes: u32,
    len_utf16: u32,
}

impl Utf16Map {
    /// The map of a text; empty, and free, when it is ASCII.
    ///
    /// # Panics
    ///
    /// Never: every non-ASCII byte it stops at starts a character.
    #[must_use]
    pub fn new(text: &str) -> Utf16Map {
        let len_bytes = text.len() as u32;
        if text.is_ascii() {
            return Utf16Map {
                points: Vec::new(),
                len_bytes,
                len_utf16: len_bytes,
            };
        }
        let mut points = Vec::new();
        let mut extra: i64 = 0; // utf16 - bytes so far
        let bytes = text.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            // Skip ASCII eight bytes at a time.
            if i + 8 <= bytes.len() {
                let w = u64::from_le_bytes(bytes[i..i + 8].try_into().unwrap());
                if w & 0x8080_8080_8080_8080 == 0 {
                    i += 8;
                    continue;
                }
            }
            if bytes[i] < 0x80 {
                i += 1;
                continue;
            }
            let c = text[i..].chars().next().unwrap();
            let bl = c.len_utf8() as u32;
            let b = i as u32;
            let u = (i64::from(b) + extra) as u32;
            let ul = c.len_utf16() as u32;
            points.push([b, u, b + bl, u + ul]);
            extra += i64::from(ul) - i64::from(bl);
            i += bl as usize;
        }
        Utf16Map {
            points,
            len_bytes,
            len_utf16: (i64::from(len_bytes) + extra) as u32,
        }
    }
    #[must_use]
    /// Whether offsets are the same in both units.
    pub fn is_identity(&self) -> bool {
        self.points.is_empty()
    }
    #[must_use]
    /// The text's length in UTF-16 code units.
    pub fn len_utf16(&self) -> u32 {
        self.len_utf16
    }
    #[must_use]
    /// Retained bytes.
    pub fn heap_bytes(&self) -> usize {
        self.points.capacity() * 16
    }
    #[must_use]
    /// The UTF-16 offset of a byte offset; inside a character, its start.
    pub fn to_utf16(&self, byte: u32) -> u32 {
        if self.points.is_empty() {
            return byte.min(self.len_bytes);
        }
        let i = self.points.partition_point(|p| p[0] <= byte);
        if i == 0 {
            return byte;
        }
        let p = self.points[i - 1];
        if byte < p[2] {
            p[1]
        } else {
            p[3] + (byte - p[2])
        }
    }
    #[must_use]
    /// The byte offset of a UTF-16 offset; inside a character, its start.
    pub fn to_byte(&self, utf16: u32) -> u32 {
        if self.points.is_empty() {
            return utf16.min(self.len_bytes);
        }
        let utf16 = utf16.min(self.len_utf16);
        let i = self.points.partition_point(|p| p[1] <= utf16);
        if i == 0 {
            return utf16;
        }
        let p = self.points[i - 1];
        if utf16 < p[3] {
            p[0]
        } else {
            p[2] + (utf16 - p[3])
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_trips_at_char_boundaries() {
        let s = "a'é😀'/* ü 😀 */b\u{feff}c日本";
        let m = Utf16Map::new(s);
        for (b, _) in s.char_indices().chain(std::iter::once((s.len(), ' '))) {
            let u = s[..b].encode_utf16().count() as u32;
            assert_eq!(m.to_utf16(b as u32), u, "byte {b}");
            assert_eq!(m.to_byte(u), b as u32, "utf16 {u}");
        }
        // The middle of a surrogate pair maps to the pair's start.
        let pair = s.find('😀').unwrap();
        let u = s[..pair].encode_utf16().count() as u32;
        assert_eq!(m.to_byte(u + 1), pair as u32);
    }
}
