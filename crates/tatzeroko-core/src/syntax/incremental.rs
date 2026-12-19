//! Incremental reparsing prototype: an edit strictly inside a block re-lexes and
//! re-parses only that block and splices the result into the arena. Anything
//! else (an edit touching the braces, a block that no longer lexes or parses
//! as exactly one closed block) falls back to a full parse.
//!
//! Validity: lexing is context-free at token boundaries, and a block starts
//! with `{` and ends with `}` (single-character tokens), so if the re-lexed
//! region ends with that `}` at the shifted end, every token outside it is
//! unchanged; the parser reads a block the same way wherever it stands, as
//! long as its nesting stays below the parser's limit. A block parsed alone
//! counts its nesting from 0, where a full parse counts from the depth the
//! block stands at, which the tree does not record. So the splice also bounds
//! that depth: at most the tree's deepest nesting less the old block's own,
//! which a parse of the old block gives. Where the block's new nesting on top
//! of that could reach the limit, it falls back to a full parse.

// Offsets are below 2^32 (the bindings refuse longer texts) and an edit's
// byte delta fits in i64; a shifted offset lies inside the new text, so it is
// never negative. The splice reads best as one function.
#![allow(
    clippy::cast_possible_wrap,
    clippy::cast_sign_loss,
    clippy::too_many_lines
)]

use crate::syntax::kinds::SyntaxKind::{BLOCK, R_BRACE};
use crate::syntax::lexer::lex;
use crate::syntax::parser::{Input, MAX_DEPTH, parse_block};
use crate::syntax::sink::drive;
use crate::syntax::tree::{NO_NODE, NodeId, Tree, TreeBuilder};
use crate::syntax::{Document, Utf16Map};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
/// How [`edit`] rebuilt the tree.
pub enum Reparse {
    /// Only one block was re-lexed and re-parsed.
    Block {
        /// How many tokens the block has.
        tokens: usize,
    },
    /// The whole file was parsed again.
    Full,
}

/// The source-region provenance produced by one byte edit.
///
/// Ranges are UTF-8 byte offsets in the document before and after the edit.
/// A block delta identifies the complete reparsed block, not merely the
/// characters typed by the editor. `Full` is conservative: consumers must not
/// infer that any syntax outside the edit survived.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SyntaxDelta {
    /// The old source range represented by the reparsed region.
    pub old_range: (u32, u32),
    /// The new source range represented by the reparsed region.
    pub new_range: (u32, u32),
    /// The old source range in UTF-16 code units.
    pub old_utf16_range: (u32, u32),
    /// The new source range in UTF-16 code units.
    pub new_utf16_range: (u32, u32),
    /// Number of tokens in the replacement region.
    pub reparsed_tokens: usize,
    /// Whether the whole document was reparsed.
    pub full_reparse: bool,
}

/// The innermost `BLOCK` whose inside (between its braces) contains `start..end`.
#[must_use]
pub fn enclosing_block(tree: &Tree, start: u32, end: u32) -> Option<NodeId> {
    let t = tree.token_at(start)?;
    let mut n = tree.token_parent(t);
    loop {
        if tree.node_kind[n as usize] == BLOCK {
            let (bs, be) = tree.node_range(n);
            if bs < start && end < be {
                // The edit must not touch the braces themselves.
                return Some(n);
            }
        }
        let p = tree.node_parent[n as usize];
        if p == NO_NODE {
            return None;
        }
        n = p;
    }
}

/// Applies a byte-range edit; returns how the tree was rebuilt.
pub fn edit(doc: &mut Document, start: u32, end: u32, insert: &str) -> Reparse {
    edit_with_delta(doc, start, end, insert).0
}

/// Applies a byte-range edit and returns the parser result plus exact edit
/// provenance for semantic consumers.
///
/// This is intentionally a parser-only seam. It does not assign stable node
/// identities: arena node IDs remain valid only for the returned tree.
pub fn edit_with_delta(
    doc: &mut Document,
    start: u32,
    end: u32,
    insert: &str,
) -> (Reparse, SyntaxDelta) {
    let old_len = doc.text.len() as u32;
    let old_utf16_len = doc.utf16.len_utf16();
    let mut text = String::with_capacity(doc.text.len() + insert.len());
    text.push_str(&doc.text[..start as usize]);
    text.push_str(insert);
    text.push_str(&doc.text[end as usize..]);
    let delta = insert.len() as i64 - i64::from(end - start);
    let block = enclosing_block(&doc.tree, start, end);
    let Some(block) = block else {
        doc.tree = crate::syntax::tree::parse_tree(&text);
        let new_utf16 = Utf16Map::new(&text);
        doc.utf16 = new_utf16;
        doc.text = text;
        return (
            Reparse::Full,
            SyntaxDelta {
                old_range: (0, old_len),
                new_range: (0, doc.text.len() as u32),
                old_utf16_range: (0, old_utf16_len),
                new_utf16_range: (0, doc.utf16.len_utf16()),
                reparsed_tokens: doc.tree.token_count(),
                full_reparse: true,
            },
        );
    };

    let old_range = doc.tree.node_range(block);
    let old_utf16_block_range = (
        doc.utf16.to_utf16(old_range.0),
        doc.utf16.to_utf16(old_range.1),
    );
    let Some((tree, tokens)) = splice_block(&doc.tree, &doc.text, &text, block, delta) else {
        doc.tree = crate::syntax::tree::parse_tree(&text);
        let new_utf16 = Utf16Map::new(&text);
        doc.utf16 = new_utf16;
        doc.text = text;
        return (
            Reparse::Full,
            SyntaxDelta {
                old_range: (0, old_len),
                new_range: (0, doc.text.len() as u32),
                old_utf16_range: (0, old_utf16_len),
                new_utf16_range: (0, doc.utf16.len_utf16()),
                reparsed_tokens: doc.tree.token_count(),
                full_reparse: true,
            },
        );
    };

    let new_range = (old_range.0, (i64::from(old_range.1) + delta) as u32);
    let new_utf16 = Utf16Map::new(&text);
    let new_utf16_range = (
        new_utf16.to_utf16(new_range.0),
        new_utf16.to_utf16(new_range.1),
    );
    doc.tree = tree;
    doc.utf16 = new_utf16;
    doc.text = text;
    (
        Reparse::Block { tokens },
        SyntaxDelta {
            old_range,
            new_range,
            old_utf16_range: old_utf16_block_range,
            new_utf16_range,
            reparsed_tokens: tokens,
            full_reparse: false,
        },
    )
}

fn splice_block(
    old: &Tree,
    old_text: &str,
    text: &str,
    b: NodeId,
    delta: i64,
) -> Option<(Tree, usize)> {
    // Experiment D fix: the old block must itself have been closed by its own `}` (its last token
    // is a direct R_BRACE). A block that error recovery ended elsewhere shaped the parse around it,
    // which a block-local splice would keep stale (found by phase 4's undo-after-`{` script).
    let last = old.node_tok_end[b as usize].checked_sub(1)?;
    if old.tok_kind[last as usize] != R_BRACE || !old.direct_tokens(b).any(|x| x == last) {
        return None;
    }
    let (bs, be) = old.node_range(b);
    let new_be = (i64::from(be) + delta) as u32;
    let slice = &text[bs as usize..new_be as usize];
    let lexed = lex(slice);
    // The block must still end with its own `}` exactly at the shifted end.
    if lexed.kinds.last() != Some(&R_BRACE) {
        return None;
    }
    let input = Input::new(slice, &lexed);
    let parsed = parse_block(&input)?;
    let (mut events, errors) = (parsed.events, parsed.errors);
    if errors.iter().any(|&(_, m)| m == "expected '}'") {
        return None;
    }

    // Fuzzing fix: the nesting limit (see the module comment). The tree's
    // deepest nesting was below the limit, so the old block parses alone as it
    // did in place, and it stood at most `old.max_depth - old_depth` deep.
    if old.max_depth >= MAX_DEPTH {
        return None;
    }
    let old_slice = &old_text[bs as usize..be as usize];
    let old_lexed = lex(old_slice);
    let old_depth = parse_block(&Input::new(old_slice, &old_lexed))?.max_depth;
    let max_depth = old.max_depth.saturating_sub(old_depth) + parsed.max_depth;
    if max_depth >= MAX_DEPTH {
        return None;
    }
    let mut builder = TreeBuilder::with_capacity(lexed.len(), slice.len() as u32);
    drive(&lexed, &input, &mut events, &mut builder);
    let mini = builder.finish();
    if mini.node_kind.first() != Some(&BLOCK)
        || mini.node_tok_end[0] as usize != mini.tok_kind.len()
    {
        return None;
    }

    let (ft, tend) = (old.node_first_tok[b as usize], old.node_tok_end[b as usize]);
    let old_end = old.node_end[b as usize];
    let dn = mini.node_kind.len() as i64 - i64::from(old_end - b);
    let dt = mini.tok_kind.len() as i64 - i64::from(tend - ft);
    let shift_node = |x: u32| {
        if x != NO_NODE && x >= old_end {
            (i64::from(x) + dn) as u32
        } else {
            x
        }
    };
    let shift_tok = |x: u32| {
        if x >= tend {
            (i64::from(x) + dt) as u32
        } else {
            x
        }
    };

    let mut t = Tree {
        max_depth: old.max_depth.max(max_depth),
        ..Tree::default()
    };
    let n_tok = (old.tok_kind.len() as i64 + dt) as usize;
    t.tok_kind.reserve_exact(n_tok);
    t.tok_start.reserve_exact(n_tok + 1);
    t.tok_kind.extend_from_slice(&old.tok_kind[..ft as usize]);
    t.tok_kind.extend_from_slice(&mini.tok_kind);
    t.tok_kind.extend_from_slice(&old.tok_kind[tend as usize..]);
    t.tok_start.extend_from_slice(&old.tok_start[..ft as usize]);
    t.tok_start.extend(
        mini.tok_start[..mini.tok_kind.len()]
            .iter()
            .map(|&s| s + bs),
    );
    t.tok_start.extend(
        old.tok_start[tend as usize..]
            .iter()
            .map(|&s| (i64::from(s) + delta) as u32),
    );

    let n_nodes = (old.node_kind.len() as i64 + dn) as usize;
    t.node_kind.reserve_exact(n_nodes);
    t.node_parent.reserve_exact(n_nodes);
    t.node_end.reserve_exact(n_nodes);
    t.node_first_tok.reserve_exact(n_nodes);
    t.node_tok_end.reserve_exact(n_nodes);
    let (b_us, oe) = (b as usize, old_end as usize);
    t.node_kind.extend_from_slice(&old.node_kind[..b_us]);
    t.node_kind.extend_from_slice(&mini.node_kind);
    t.node_kind.extend_from_slice(&old.node_kind[oe..]);
    let parent_of_b = old.node_parent[b_us];
    t.node_parent
        .extend(old.node_parent[..b_us].iter().copied());
    t.node_parent.extend(
        mini.node_parent
            .iter()
            .map(|&p| if p == NO_NODE { parent_of_b } else { p + b }),
    );
    t.node_parent
        .extend(old.node_parent[oe..].iter().map(|&p| shift_node(p)));
    t.node_end
        .extend(old.node_end[..b_us].iter().map(|&x| shift_node(x)));
    t.node_end.extend(mini.node_end.iter().map(|&x| x + b));
    t.node_end
        .extend(old.node_end[oe..].iter().map(|&x| shift_node(x)));
    t.node_first_tok
        .extend(old.node_first_tok[..b_us].iter().copied());
    t.node_first_tok
        .extend(mini.node_first_tok.iter().map(|&x| x + ft));
    t.node_first_tok
        .extend(old.node_first_tok[oe..].iter().map(|&x| shift_tok(x)));
    t.node_tok_end
        .extend(old.node_tok_end[..b_us].iter().map(|&x| shift_tok(x)));
    t.node_tok_end
        .extend(mini.node_tok_end.iter().map(|&x| x + ft));
    t.node_tok_end
        .extend(old.node_tok_end[oe..].iter().map(|&x| shift_tok(x)));

    // Diagnostics: the block's own are replaced; later ones shift.
    t.errors = old
        .errors
        .iter()
        // Experiment D fix: `<=`. An error at the block's `{` belongs to the statement before it
        // (errors sit at the next token), and a block's own parse never reports at its opening brace.
        .filter(|&&(o, _)| o <= bs)
        .copied()
        .chain(errors.iter().map(|&(tok, m)| {
            let raw = input.raw[tok as usize] as usize;
            (lexed.starts[raw] + bs, m)
        }))
        .chain(
            old.errors
                .iter()
                .filter(|&&(o, _)| o >= be)
                .map(|&(o, m)| ((i64::from(o) + delta) as u32, m)),
        )
        .collect();
    Some((t, mini.tok_kind.len()))
}
