//! Handwritten lossless Apex lexer over UTF-8 bytes.
//!
//! Every byte of the input belongs to exactly one token: trivia (whitespace,
//! line and block comments) and invalid characters are tokens too. Offsets are
//! UTF-8 byte offsets. Word, number and string rules follow core's `lexer.ts`
//! (so token boundaries agree with the TypeScript lexer), except that
//! multi-character operators other than those starting with `>` are joined.

use crate::syntax::kinds::SyntaxKind::{
    self, AMP, AMP2, AMPEQ, AT, BANG, BLOCK_COMMENT, CARET, CARETEQ, COLON, COMMA, DOT, EQ, EQ2,
    EQ3, ERROR_TOKEN, FAT_ARROW, GT, IDENT, L_BRACE, L_BRACK, L_PAREN, LINE_COMMENT, LT, LTEQ,
    MINUS, MINUS2, MINUSEQ, NEQ, NEQ2, NUMBER, PERCENT, PERCENTEQ, PIPE, PIPE2, PIPEEQ, PLUS,
    PLUS2, PLUSEQ, Q2, QDOT, QUESTION, R_BRACE, R_BRACK, R_PAREN, SEMI, SHL, SHLEQ, SLASH, SLASHEQ,
    STAR, STAREQ, STRING, TILDE, WHITESPACE,
};

/// Raw tokens of one file: `starts` has one extra entry, the text length.
#[derive(Default, Clone)]
pub struct Lexed {
    /// Each token's kind, trivia included.
    pub kinds: Vec<SyntaxKind>,
    /// Each token's start in UTF-8 bytes, then the text's length.
    pub starts: Vec<u32>,
}

impl Lexed {
    #[must_use]
    /// How many tokens there are.
    pub fn len(&self) -> usize {
        self.kinds.len()
    }
    #[must_use]
    /// Whether there are none.
    pub fn is_empty(&self) -> bool {
        self.kinds.is_empty()
    }
    #[must_use]
    /// The byte range of token `i`.
    pub fn range(&self, i: usize) -> (u32, u32) {
        (self.starts[i], self.starts[i + 1])
    }
}

#[inline]
fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$'
}
#[inline]
fn is_ident_continue(b: u8) -> bool {
    is_ident_start(b) || b.is_ascii_digit()
}
#[inline]
fn utf8_len(lead: u8) -> usize {
    match lead {
        0x00..=0x7f => 1,
        0xc0..=0xdf => 2,
        0xe0..=0xef => 3,
        _ => 4,
    }
}
/// Width of a whitespace character at `i`, as `lexer.ts` counts whitespace:
/// code points up to U+0020, U+00A0 and U+FEFF.
#[inline]
fn whitespace_at(b: &[u8], i: usize) -> usize {
    let c = b[i];
    if c <= 0x20 {
        1
    } else if c == 0xc2 && b.get(i + 1) == Some(&0xa0) {
        2
    } else if c == 0xef && b.get(i + 1) == Some(&0xbb) && b.get(i + 2) == Some(&0xbf) {
        3
    } else {
        0
    }
}

#[must_use]
/// Splits a text into tokens, trivia included; every byte is in exactly one.
pub fn lex(text: &str) -> Lexed {
    let b = text.as_bytes();
    let n = b.len();
    let mut out = Lexed {
        kinds: Vec::with_capacity(n / 3 + 16),
        starts: Vec::with_capacity(n / 3 + 17),
    };
    let mut i = 0usize;
    while i < n {
        let start = i;
        let c = b[i];
        let kind = if whitespace_at(b, i) > 0 {
            while i < n {
                let w = whitespace_at(b, i);
                if w == 0 {
                    break;
                }
                i += w;
            }
            WHITESPACE
        } else if is_ident_start(c) {
            i += 1;
            while i < n && is_ident_continue(b[i]) {
                i += 1;
            }
            IDENT
        } else if c.is_ascii_digit() {
            i += 1;
            while i < n {
                let d = b[i];
                let continues =
                    is_ident_continue(d) || (d == b'.' && i + 1 < n && b[i + 1].is_ascii_digit());
                if !continues {
                    break;
                }
                i += 1;
            }
            NUMBER
        } else if c == b'\'' {
            if b[i..].starts_with(b"'''") {
                i = match find(b, i + 3, b"'''") {
                    Some(p) => p + 3,
                    None => n,
                };
            } else {
                i += 1;
                while i < n {
                    let d = b[i];
                    if d == b'\\' {
                        i += 1;
                        if i < n {
                            i += utf8_len(b[i]);
                        }
                    } else if d == b'\'' {
                        i += 1;
                        break;
                    } else if d == b'\n' {
                        break;
                    } else {
                        i += 1;
                    }
                }
                i = i.min(n);
            }
            STRING
        } else if c == b'/' && i + 1 < n && b[i + 1] == b'/' {
            i = match memchr(b'\n', &b[i..]) {
                Some(p) => i + p,
                None => n,
            };
            LINE_COMMENT
        } else if c == b'/' && i + 1 < n && b[i + 1] == b'*' {
            i = match find(b, i + 2, b"*/") {
                Some(p) => p + 2,
                None => n,
            };
            BLOCK_COMMENT
        } else if c >= 0x80 {
            i += utf8_len(c);
            ERROR_TOKEN
        } else {
            let (k, w) = punct(b, i);
            i += w;
            k
        };
        out.kinds.push(kind);
        out.starts.push(start as u32);
    }
    out.starts.push(n as u32);
    out
}

#[inline]
fn memchr(needle: u8, hay: &[u8]) -> Option<usize> {
    hay.iter().position(|&x| x == needle)
}

fn find(b: &[u8], from: usize, pat: &[u8]) -> Option<usize> {
    if from >= b.len() {
        return None;
    }
    let first = pat[0];
    let mut i = from;
    while i + pat.len() <= b.len() {
        {
            let p = memchr(first, &b[i..=b.len() - pat.len()])?;
            i += p;
            if &b[i..i + pat.len()] == pat {
                return Some(i);
            }
            i += 1;
        }
    }
    None
}

/// Punctuation at `i`: its kind and width in bytes.
#[inline]
fn punct(b: &[u8], i: usize) -> (SyntaxKind, usize) {
    let at = |k: usize| -> u8 { b.get(i + k).copied().unwrap_or(0) };
    match b[i] {
        b'(' => (L_PAREN, 1),
        b')' => (R_PAREN, 1),
        b'{' => (L_BRACE, 1),
        b'}' => (R_BRACE, 1),
        b'[' => (L_BRACK, 1),
        b']' => (R_BRACK, 1),
        b';' => (SEMI, 1),
        b',' => (COMMA, 1),
        b'.' => (DOT, 1),
        b'@' => (AT, 1),
        b':' => (COLON, 1),
        b'~' => (TILDE, 1),
        b'>' => (GT, 1),
        b'?' => match at(1) {
            b'.' if !at(2).is_ascii_digit() => (QDOT, 2),
            b'?' => (Q2, 2),
            _ => (QUESTION, 1),
        },
        b'=' => match (at(1), at(2)) {
            (b'=', b'=') => (EQ3, 3),
            (b'=', _) => (EQ2, 2),
            (b'>', _) => (FAT_ARROW, 2),
            _ => (EQ, 1),
        },
        b'!' => match (at(1), at(2)) {
            (b'=', b'=') => (NEQ2, 3),
            (b'=', _) => (NEQ, 2),
            _ => (BANG, 1),
        },
        b'<' => match (at(1), at(2)) {
            (b'<', b'=') => (SHLEQ, 3),
            (b'<', _) => (SHL, 2),
            (b'=', _) => (LTEQ, 2),
            _ => (LT, 1),
        },
        b'&' => match at(1) {
            b'&' => (AMP2, 2),
            b'=' => (AMPEQ, 2),
            _ => (AMP, 1),
        },
        b'|' => match at(1) {
            b'|' => (PIPE2, 2),
            b'=' => (PIPEEQ, 2),
            _ => (PIPE, 1),
        },
        b'+' => match at(1) {
            b'+' => (PLUS2, 2),
            b'=' => (PLUSEQ, 2),
            _ => (PLUS, 1),
        },
        b'-' => match at(1) {
            b'-' => (MINUS2, 2),
            b'=' => (MINUSEQ, 2),
            _ => (MINUS, 1),
        },
        b'*' => {
            if at(1) == b'=' {
                (STAREQ, 2)
            } else {
                (STAR, 1)
            }
        }
        b'/' => {
            if at(1) == b'=' {
                (SLASHEQ, 2)
            } else {
                (SLASH, 1)
            }
        }
        b'%' => {
            if at(1) == b'=' {
                (PERCENTEQ, 2)
            } else {
                (PERCENT, 1)
            }
        }
        b'^' => {
            if at(1) == b'=' {
                (CARETEQ, 2)
            } else {
                (CARET, 1)
            }
        }
        _ => (ERROR_TOKEN, 1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn kinds(s: &str) -> Vec<SyntaxKind> {
        lex(s).kinds
    }
    #[test]
    fn lossless_and_operators() {
        let s = "a==b&&c?.d??e /* x */ // y\n'str\\'s' 1.5L >>= é😀\u{feff}#";
        let l = lex(s);
        let mut rebuilt = String::new();
        for i in 0..l.len() {
            let (a, b) = l.range(i);
            rebuilt.push_str(&s[a as usize..b as usize]);
        }
        assert_eq!(rebuilt, s);
        assert_eq!(
            kinds("a==b&&c?.d??e"),
            vec![IDENT, EQ2, IDENT, AMP2, IDENT, QDOT, IDENT, Q2, IDENT]
        );
        assert_eq!(kinds("x>>=1"), vec![IDENT, GT, GT, EQ, NUMBER]);
        assert_eq!(
            kinds("a?.5:1"),
            vec![IDENT, QUESTION, DOT, NUMBER, COLON, NUMBER]
        );
        assert_eq!(kinds("'abc"), vec![STRING]);
        assert_eq!(kinds("/* open"), vec![BLOCK_COMMENT]);
        assert_eq!(kinds("é😀"), vec![ERROR_TOKEN, ERROR_TOKEN]);
    }
}
