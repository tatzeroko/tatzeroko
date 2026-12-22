//! The Apex lexer the resolver reads: words, literals and single punctuation
//! characters, without trivia. [`crate::syntax`] has the lossless one.
//!
//! It reads UTF-16 code units, as JavaScript strings hold them, so every
//! offset is the one `charCodeAt` would give: no position map is needed at
//! the boundary, and a file with characters outside the BMP is
//! read like any other, each lone surrogate included.

/// Token kinds. Punctuation is its own character code, so kinds below 32 are reserved.
pub mod kind {
    /// No token: what a reader gets past the last one.
    pub const EOF: u8 = 0;
    /// An identifier or keyword: ASCII letters, digits, `_` and `$`.
    pub const IDENT: u8 = 1;
    /// A number literal with any suffix.
    pub const NUMBER: u8 = 2;
    /// A string literal in single quotes, or a `'''` text block.
    pub const STRING: u8 = 3;
    /// Any code unit beyond ASCII that is not whitespace.
    pub const NON_ASCII: u8 = 127;
}

/// The tokens of one text as parallel arrays.
///
/// Comments and whitespace are not tokens. Every block comment is kept in
/// `docs` as a triple `[index of the token after it, start, end]`, ascending
/// by token index, so that a declaration can find its doc comment.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Tokens {
    /// Each token's kind: a [`kind`] constant or a punctuation character code.
    pub kind: Vec<u8>,
    /// Each token's first code unit.
    pub start: Vec<u32>,
    /// Each token's end, exclusive.
    pub end: Vec<u32>,
    /// Block comments as flat `[next token, start, end]` triples.
    pub docs: Vec<u32>,
}

impl Tokens {
    /// How many tokens there are.
    #[must_use]
    pub fn len(&self) -> usize {
        self.kind.len()
    }

    /// Whether there are none.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.kind.is_empty()
    }

    fn push(&mut self, token_kind: u8, from: usize, to: usize) {
        self.kind.push(token_kind);
        self.start.push(from as u32);
        self.end.push(to as u32);
    }
}

const fn is_ident_start(code: u16) -> bool {
    matches!(code, 0x61..=0x7a | 0x41..=0x5a | 0x5f | 0x24)
}

const fn is_digit(code: u16) -> bool {
    matches!(code, 0x30..=0x39)
}

const QUOTE: u16 = 0x27;
const SLASH: u16 = 0x2f;
const STAR: u16 = 0x2a;
const BACKSLASH: u16 = 0x5c;
const LINE_FEED: u16 = 0x0a;
const DOT: u16 = 0x2e;

/// The index of `needle` in `text` at or after `from`, as `indexOf` finds it.
fn index_of(text: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if from > text.len() || needle.len() > text.len() - from {
        return None;
    }
    text[from..]
        .windows(needle.len())
        .position(|window| window == needle)
        .map(|at| at + from)
}

/// Splits Apex source, given as UTF-16 code units, into tokens in one pass.
///
/// Never fails: unterminated strings end at the line break and unterminated
/// comments at the end of the text, so half-typed source still has tokens.
/// Offsets are `u32`; the bindings refuse texts of 2³² code units or more.
#[must_use]
pub fn tokenize(text: &[u16]) -> Tokens {
    let length = text.len();
    // The same first guess as core: one token per four code units.
    let capacity = (length >> 2).max(64);
    let mut tokens = Tokens {
        kind: Vec::with_capacity(capacity),
        start: Vec::with_capacity(capacity),
        end: Vec::with_capacity(capacity),
        docs: Vec::new(),
    };
    let at = |i: usize| text.get(i).copied();
    let mut i = 0;

    while i < length {
        let code = text[i];
        // Control characters, space, byte order mark and no-break space.
        if code <= 32 || code == 0xfeff || code == 0xa0 {
            i += 1;
            continue;
        }

        if is_ident_start(code) {
            let from = i;
            i += 1;
            while at(i).is_some_and(|next| is_ident_start(next) || is_digit(next)) {
                i += 1;
            }
            tokens.push(kind::IDENT, from, i);
            continue;
        }

        // `//` and `/*`; a lone `/` falls through to punctuation.
        if code == SLASH {
            match at(i + 1) {
                Some(SLASH) => {
                    i = index_of(text, &[LINE_FEED], i).map_or(length, |line_break| line_break + 1);
                    continue;
                }
                Some(STAR) => {
                    let to =
                        index_of(text, &[STAR, SLASH], i + 2).map_or(length, |close| close + 2);
                    tokens
                        .docs
                        .extend([tokens.kind.len() as u32, i as u32, to as u32]);
                    i = to;
                    continue;
                }
                _ => {}
            }
        }

        // String literals in single quotes; `'''` text blocks run to the next `'''`.
        if code == QUOTE {
            let from = i;
            if text[i..].starts_with(&[QUOTE, QUOTE, QUOTE]) {
                i = index_of(text, &[QUOTE, QUOTE, QUOTE], i + 3).map_or(length, |close| close + 3);
            } else {
                i += 1;
                while let Some(next) = at(i) {
                    if next == BACKSLASH {
                        // A backslash escapes the code unit after it.
                        i += 2;
                    } else if next == QUOTE {
                        i += 1;
                        break;
                    } else if next == LINE_FEED {
                        break;
                    } else {
                        i += 1;
                    }
                }
                // An escape at the end of the text steps past it.
                i = i.min(length);
            }
            tokens.push(kind::STRING, from, i);
            continue;
        }

        // Digits, then letters and digits (suffixes such as `L`), and a `.`
        // only when a digit follows it.
        if is_digit(code) {
            let from = i;
            i += 1;
            while let Some(next) = at(i) {
                let continues = is_digit(next)
                    || is_ident_start(next)
                    || (next == DOT && at(i + 1).is_some_and(is_digit));
                if !continues {
                    break;
                }
                i += 1;
            }
            tokens.push(kind::NUMBER, from, i);
            continue;
        }

        // Punctuation is its own character code; anything beyond ASCII is 127.
        let punctuation = if code < 128 {
            code as u8
        } else {
            kind::NON_ASCII
        };
        tokens.push(punctuation, i, i + 1);
        i += 1;
    }

    tokens
}

/// Tokenizes UTF-8 text, giving offsets in UTF-16 code units as [`tokenize`] does.
#[must_use]
pub fn tokenize_str(text: &str) -> Tokens {
    let units: Vec<u16> = text.encode_utf16().collect();
    tokenize(&units)
}

#[cfg(test)]
mod tests {
    use super::{kind, tokenize_str};

    /// `kind text` of each token, punctuation as its character.
    fn describe(text: &str) -> Vec<String> {
        let units: Vec<u16> = text.encode_utf16().collect();
        let tokens = tokenize_str(text);
        (0..tokens.len())
            .map(|i| {
                let span = &units[tokens.start[i] as usize..tokens.end[i] as usize];
                let word = String::from_utf16_lossy(span);
                match tokens.kind[i] {
                    kind::IDENT => format!("ident {word}"),
                    kind::NUMBER => format!("number {word}"),
                    kind::STRING => format!("string {word}"),
                    kind::NON_ASCII => format!("other {span:?}"),
                    punctuation => format!("{}", punctuation as char),
                }
            })
            .collect()
    }

    #[test]
    fn reads_words_numbers_strings_and_punctuation() {
        assert_eq!(
            describe("Integer x = 1.5e3L + y.size(); // done"),
            [
                "ident Integer",
                "ident x",
                "=",
                "number 1.5e3L",
                "+",
                "ident y",
                ".",
                "ident size",
                "(",
                ")",
                ";"
            ]
        );
    }

    #[test]
    fn keeps_operators_as_single_characters() {
        assert_eq!(
            describe("a>=b>>c"),
            ["ident a", ">", "=", "ident b", ">", ">", "ident c"]
        );
    }

    #[test]
    fn ends_unterminated_strings_at_the_line_break() {
        assert_eq!(describe("'open\nx"), ["string 'open", "ident x"]);
        assert_eq!(describe(r"'a\'b' c"), [r"string 'a\'b'", "ident c"]);
        assert_eq!(
            describe("'''one\ntwo''' x"),
            ["string '''one\ntwo'''", "ident x"]
        );
    }

    #[test]
    fn steps_past_an_escape_at_the_end() {
        let tokens = tokenize_str("'\\");
        assert_eq!((tokens.start[0], tokens.end[0]), (0, 2));
    }

    #[test]
    fn records_block_comments_before_the_next_token() {
        let tokens = tokenize_str("a /** doc */ b /* open");
        assert_eq!(tokens.docs, [1, 2, 12, 2, 15, 22]);
        assert_eq!(tokens.len(), 2);
    }

    #[test]
    fn counts_offsets_in_utf16_code_units() {
        // `é` is one unit, `😀` two; each non-ASCII unit is its own token.
        let tokens = tokenize_str("é 😀 x");
        assert_eq!(
            tokens.kind,
            [
                kind::NON_ASCII,
                kind::NON_ASCII,
                kind::NON_ASCII,
                kind::IDENT
            ]
        );
        assert_eq!(tokens.start, [0, 2, 3, 5]);
        assert_eq!(tokens.end, [1, 3, 4, 6]);
    }

    #[test]
    fn skips_byte_order_marks_and_no_break_spaces() {
        assert_eq!(describe("\u{feff}a\u{a0}b"), ["ident a", "ident b"]);
    }
}
