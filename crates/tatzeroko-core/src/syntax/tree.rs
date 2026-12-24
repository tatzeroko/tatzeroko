//! The handwritten tree: one immutable arena per file, nodes in pre-order in
//! parallel arrays, tokens (trivia included) in parallel arrays, text kept by
//! the caller. Spans are token indexes; offsets are UTF-8 bytes.
//!
//! Per token: kind (2 B) + start (4 B). Per node: kind (2 B) + parent, subtree
//! end, first token, token end (4 × 4 B) = 18 B.

use crate::syntax::kinds::SyntaxKind::{self, SOURCE_FILE};
use crate::syntax::sink::Sink;

/// A node's index in pre-order; the root is 0.
pub type NodeId = u32;
/// The parent of the root.
pub const NO_NODE: NodeId = u32::MAX;

#[derive(Default, Clone)]
/// One file's tree: nodes in pre-order and tokens, each in parallel arrays.
pub struct Tree {
    /// Each token's kind.
    pub tok_kind: Vec<SyntaxKind>,
    /// Token starts plus one final entry, the text length.
    pub tok_start: Vec<u32>,
    /// Each node's kind.
    pub node_kind: Vec<SyntaxKind>,
    /// Each node's parent, or [`NO_NODE`].
    pub node_parent: Vec<NodeId>,
    /// Index after the last node of the subtree.
    pub node_end: Vec<NodeId>,
    /// Each node's first token.
    pub node_first_tok: Vec<u32>,
    /// The token after each node's last.
    pub node_tok_end: Vec<u32>,
    /// (byte offset, message)
    pub errors: Vec<(u32, &'static str)>,
    /// The deepest nesting the parser reached, or a bound on it after
    /// block-local reparses; incremental reparsing reads it.
    pub max_depth: u32,
}

#[derive(Default)]
pub(crate) struct TreeBuilder {
    tree: Tree,
    stack: Vec<NodeId>,
    text_len: u32,
}

impl TreeBuilder {
    #[must_use]
    pub fn with_capacity(tokens: usize, text_len: u32) -> Self {
        let nodes = tokens / 2 + 8;
        TreeBuilder {
            tree: Tree {
                tok_kind: Vec::with_capacity(tokens),
                tok_start: Vec::with_capacity(tokens + 1),
                node_kind: Vec::with_capacity(nodes),
                node_parent: Vec::with_capacity(nodes),
                node_end: Vec::with_capacity(nodes),
                node_first_tok: Vec::with_capacity(nodes),
                node_tok_end: Vec::with_capacity(nodes),
                errors: Vec::new(),
                max_depth: 0,
            },
            stack: Vec::new(),
            text_len,
        }
    }
    #[must_use]
    pub fn finish(mut self) -> Tree {
        self.tree.tok_start.push(self.text_len);
        let t = &mut self.tree;
        t.tok_kind.shrink_to_fit();
        t.tok_start.shrink_to_fit();
        t.node_kind.shrink_to_fit();
        t.node_parent.shrink_to_fit();
        t.node_end.shrink_to_fit();
        t.node_first_tok.shrink_to_fit();
        t.node_tok_end.shrink_to_fit();
        self.tree
    }
}

impl Sink for TreeBuilder {
    #[inline]
    fn start_node(&mut self, kind: SyntaxKind) {
        let t = &mut self.tree;
        let id = t.node_kind.len() as NodeId;
        t.node_kind.push(kind);
        t.node_parent
            .push(self.stack.last().copied().unwrap_or(NO_NODE));
        t.node_end.push(0);
        t.node_first_tok.push(t.tok_kind.len() as u32);
        t.node_tok_end.push(0);
        self.stack.push(id);
    }
    #[inline]
    fn token(&mut self, kind: SyntaxKind, start: u32, _end: u32) {
        self.tree.tok_kind.push(kind);
        self.tree.tok_start.push(start);
    }
    #[inline]
    fn finish_node(&mut self) {
        let id = self.stack.pop().unwrap() as usize;
        let t = &mut self.tree;
        t.node_end[id] = t.node_kind.len() as NodeId;
        t.node_tok_end[id] = t.tok_kind.len() as u32;
    }
}

impl Tree {
    #[must_use]
    /// How many nodes there are.
    pub fn node_count(&self) -> usize {
        self.node_kind.len()
    }
    #[must_use]
    /// How many tokens there are.
    pub fn token_count(&self) -> usize {
        self.tok_kind.len()
    }
    #[must_use]
    /// The byte range of token `t`.
    pub fn tok_range(&self, t: u32) -> (u32, u32) {
        (self.tok_start[t as usize], self.tok_start[t as usize + 1])
    }
    #[must_use]
    /// The byte range of node `n`, from its first token to its last.
    pub fn node_range(&self, n: NodeId) -> (u32, u32) {
        let first = self.node_first_tok[n as usize];
        let end = self.node_tok_end[n as usize];
        (self.tok_start[first as usize], self.tok_start[end as usize])
    }
    /// Child nodes of `n`, in order.
    pub fn children(&self, n: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        let end = self.node_end[n as usize];
        let mut c = n + 1;
        std::iter::from_fn(move || {
            if c < end {
                let r = c;
                c = self.node_end[c as usize];
                Some(r)
            } else {
                None
            }
        })
    }
    /// Tokens that belong directly to `n` (not to a child node), in order.
    pub fn direct_tokens(&self, n: NodeId) -> impl Iterator<Item = u32> + '_ {
        let end_tok = self.node_tok_end[n as usize];
        let mut t = self.node_first_tok[n as usize];
        let mut child = n + 1;
        let child_end = self.node_end[n as usize];
        std::iter::from_fn(move || {
            // Skip child nodes that start at or before this token.
            while child < child_end && self.node_first_tok[child as usize] <= t {
                t = t.max(self.node_tok_end[child as usize]);
                child = self.node_end[child as usize];
            }
            if t >= end_tok {
                return None;
            }
            let r = t;
            t += 1;
            Some(r)
        })
    }
    /// The tokens of `n` without the trivia at either end, as a range of token
    /// indexes: the first non-trivia token and the one after the last. Empty,
    /// at the node's first token, when it holds only trivia.
    ///
    /// Where a declaration starts and ends: from its first annotation,
    /// modifier or keyword to its last token, comments and whitespace before
    /// and after left out.
    #[must_use]
    pub fn trimmed_token_range(&self, n: NodeId) -> (u32, u32) {
        let first = self.node_first_tok[n as usize];
        let mut end = self.node_tok_end[n as usize];
        while end > first && self.tok_kind[end as usize - 1].is_trivia() {
            end -= 1;
        }
        let mut start = first;
        while start < end && self.tok_kind[start as usize].is_trivia() {
            start += 1;
        }
        (start, end)
    }
    /// Whether the parser reported an error between two byte offsets, both
    /// included, or at the end of the text when `end` is where its last
    /// token ends, as for a declaration left unclosed: there the parser may
    /// have read the text otherwise than it was meant.
    #[must_use]
    pub fn has_error_between(&self, start: u32, end: u32) -> bool {
        let last_end = self.last_token_end();
        self.errors
            .iter()
            .any(|&(offset, _)| holds_error(start, end, last_end, offset))
    }
    /// Whether the parser reported an error outside every one of some byte
    /// ranges, each read as [`Self::has_error_between`] reads one: there no
    /// declaration holds what recovery made of the text.
    #[must_use]
    pub fn has_error_outside(&self, ranges: &[(u32, u32)]) -> bool {
        let last_end = self.last_token_end();
        self.errors.iter().any(|&(offset, _)| {
            !ranges
                .iter()
                .any(|&(start, end)| holds_error(start, end, last_end, offset))
        })
    }
    /// Where the last token that is not trivia ends; 0 when there is none.
    fn last_token_end(&self) -> u32 {
        (0..self.token_count())
            .rev()
            .find(|&token| !self.tok_kind[token].is_trivia())
            .map_or(0, |token| self.tok_range(token as u32).1)
    }
    /// Index of the token containing byte `offset` (the last token for `offset == len`).
    #[must_use]
    pub fn token_at(&self, offset: u32) -> Option<u32> {
        let n = self.tok_kind.len();
        if n == 0 {
            return None;
        }
        // tok_start is sorted; find the last start <= offset.
        let idx = self.tok_start[..n].partition_point(|&s| s <= offset);
        if idx == 0 {
            None
        } else {
            Some((idx - 1) as u32)
        }
    }
    /// The innermost node that directly owns token `t`.
    #[must_use]
    pub fn token_parent(&self, t: u32) -> NodeId {
        let mut n: NodeId = 0;
        'down: loop {
            let end = self.node_end[n as usize];
            let mut c = n + 1;
            while c < end {
                let (f, e) = (
                    self.node_first_tok[c as usize],
                    self.node_tok_end[c as usize],
                );
                if f <= t && t < e {
                    n = c;
                    continue 'down;
                }
                if f > t {
                    break;
                }
                c = self.node_end[c as usize];
            }
            return n;
        }
    }
    #[must_use]
    /// The text of token `t`.
    pub fn text_of<'a>(&self, text: &'a str, t: u32) -> &'a str {
        let (s, e) = self.tok_range(t);
        &text[s as usize..e as usize]
    }
    /// Rebuilds the source from the tokens (the lossless check).
    #[must_use]
    pub fn rebuild(&self, text: &str) -> String {
        let mut s = String::with_capacity(text.len());
        for t in 0..self.tok_kind.len() as u32 {
            s.push_str(self.text_of(text, t));
        }
        s
    }
    /// Retained heap bytes of the arrays (capacity, not length).
    #[must_use]
    pub fn heap_bytes(&self) -> usize {
        self.tok_kind.capacity() * 2
            + self.tok_start.capacity() * 4
            + self.node_kind.capacity() * 2
            + (self.node_parent.capacity()
                + self.node_end.capacity()
                + self.node_first_tok.capacity()
                + self.node_tok_end.capacity())
                * 4
            + self.errors.capacity() * std::mem::size_of::<(u32, &str)>()
    }
    /// S-expression of the non-trivia structure, for tests.
    #[must_use]
    pub fn debug(&self, text: &str) -> String {
        let mut out = String::new();
        self.debug_node(text, 0, &mut out);
        out
    }
    fn debug_node(&self, text: &str, n: NodeId, out: &mut String) {
        out.push('(');
        out.push_str(self.node_kind[n as usize].name());
        let end_tok = self.node_tok_end[n as usize];
        let mut t = self.node_first_tok[n as usize];
        let mut children = self.children(n).peekable();
        while t < end_tok || children.peek().is_some() {
            if let Some(&c) = children.peek()
                && (self.node_first_tok[c as usize] <= t || t >= end_tok)
            {
                out.push(' ');
                self.debug_node(text, c, out);
                t = self.node_tok_end[c as usize];
                children.next();
                continue;
            }
            if !self.tok_kind[t as usize].is_trivia() {
                out.push(' ');
                out.push_str(self.text_of(text, t));
            }
            t += 1;
        }
        out.push(')');
    }
}

/// Lexes and parses `text` into the handwritten tree.
#[must_use]
pub fn parse_tree(text: &str) -> Tree {
    let lexed = crate::syntax::lexer::lex(text);
    build_tree(text, &lexed)
}

#[must_use]
/// Parses a text already lexed.
pub fn build_tree(text: &str, lexed: &crate::syntax::lexer::Lexed) -> Tree {
    let input = crate::syntax::parser::Input::new(text, lexed);
    let parsed = crate::syntax::parser::parse(&input);
    let mut events = parsed.events;
    let mut b = TreeBuilder::with_capacity(lexed.len(), text.len() as u32);
    crate::syntax::sink::drive(lexed, &input, &mut events, &mut b);
    let mut tree = b.finish();
    tree.max_depth = parsed.max_depth;
    tree.errors = parsed
        .errors
        .into_iter()
        .map(|(tok, msg)| {
            let raw = input.raw[tok as usize] as usize;
            (
                lexed.starts.get(raw).copied().unwrap_or(text.len() as u32),
                msg,
            )
        })
        .collect();
    tree
}

#[allow(dead_code)]
fn _kinds_used() -> SyntaxKind {
    SOURCE_FILE
}

/// Whether an error at `offset` lies in a byte range, both ends included, or
/// past its end when the range reaches `last_end`, the end of the last token.
fn holds_error(start: u32, end: u32, last_end: u32, offset: u32) -> bool {
    (start..=end).contains(&offset) || (end >= last_end && offset >= end)
}
