//! A lossless, error-tolerant Apex syntax tree, graduated from experiments C
//! and D.
//!
//! - **Lossless:** every byte of the text is in exactly one token, trivia
//!   included, so [`tree::Tree::rebuild`] gives the text back.
//! - **Compact:** tokens and nodes are parallel arrays (6 bytes per token,
//!   18 per node), one arena per file, with no per-node allocation.
//! - **Tolerant:** the parser never fails. A token that fits nowhere becomes an
//!   `ERROR` node, and nesting beyond [`parser::MAX_DEPTH`] is read flat.
//! - **Offsets:** UTF-8 bytes inside; [`Utf16Map`] converts to the UTF-16
//!   code units editors and JavaScript use.

// Scanning code reads best with the short names of its literature (`p` for
// the parser, `b` for bytes, `i` for a position).
#![allow(clippy::many_single_char_names)]

pub mod incremental;
pub mod kinds;
pub mod lexer;
pub(crate) mod parser;
pub(crate) mod sink;
pub mod tree;
pub mod utf16;

pub use kinds::SyntaxKind;
pub use tree::{Tree, parse_tree};
pub use utf16::Utf16Map;

/// One file's text with its tree and offset map.
pub struct Document {
    /// The text the tree was parsed from.
    pub text: String,
    /// Its syntax tree.
    pub tree: Tree,
    /// UTF-8 to UTF-16 offsets of `text`.
    pub utf16: Utf16Map,
}

impl Document {
    /// Parses a text.
    #[must_use]
    pub fn open(text: String) -> Document {
        let tree = parse_tree(&text);
        let utf16 = Utf16Map::new(&text);
        Document { text, tree, utf16 }
    }

    /// Retained bytes: text, tree arrays and offset map.
    #[must_use]
    pub fn heap_bytes(&self) -> usize {
        self.text.capacity() + self.tree.heap_bytes() + self.utf16.heap_bytes()
    }
}

#[cfg(test)]
mod tests;
